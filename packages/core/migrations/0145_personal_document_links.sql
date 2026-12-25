-- SPDX-License-Identifier: AGPL-3.0-only
-- The link with which a person opens their own document (0143) without an account. Whoever has it
-- sees the document, so the database keeps only the SHA-256 of its secret, one link for each
-- document. A link that was closed or replaced leaves no row: it reads as one that never was.
create table weft.personal_document_links (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  document uuid not null,
  digest bytea not null check (octet_length(digest)=32),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp()+interval '30 days',
  primary key (company_id,id),
  unique (company_id,document),
  unique (company_id,digest),
  foreign key (company_id,document) references weft.personal_documents(company_id,id) on delete cascade
);
alter table weft.personal_document_links enable row level security;
alter table weft.personal_document_links force row level security;
create policy personal_document_links_tenant on weft.personal_document_links
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- Says whether a document has a live link and until when, and makes, renews or closes it. Only
-- the person who may work on the contact and read its notes. Null for everybody else, and when
-- the document may not be open. The team lock is the one of a withdrawal, a merge and a removal:
-- each of them comes before this or closes what this made.
create function weft.personal_document_link(p_document uuid,p_contact uuid,p_act text,p_digest bytea) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  plugin text; live timestamptz; done boolean:=false; fact uuid:=gen_random_uuid();
begin
  if p_act is not null then perform weft.lock_team(company); end if;
  select p.plugin_id into plugin from weft.personal_documents d
    join weft.plugins p on p.company_id=d.company_id and p.id=d.installation
    join weft.contacts c on c.company_id=d.company_id and c.id=p_contact
    where d.company_id=company and d.id=p_document and weft.conversation_contact(d.contact)=p_contact
      and weft.company_contact_allowed(viewer,c,true,true) and weft.personal_document_open(viewer,d);
  if not found then return null; end if;
  select l.expires_at into live from weft.personal_document_links l
    where l.company_id=company and l.document=p_document and l.expires_at>clock_timestamp();
  -- Two people can press at the same time. A first link never replaces one that is alive.
  if (p_act='make' and live is null) or p_act='renew' or (p_act='close' and live is not null) then
    delete from weft.personal_document_links l where l.company_id=company and l.document=p_document;
    if p_act='renew' and live is null then p_act:='make'; end if;
    live:=null;
    if p_act<>'close' then
      insert into weft.personal_document_links(company_id,document,digest) values(company,p_document,p_digest)
        returning expires_at into live;
    end if;
    perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.document.link_'||p_act,1,
      'contact',p_contact,'plugin_actions',30);
    perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.plugin.document.link_'||p_act,1,
      'contact',p_contact,jsonb_build_object('plugin_id',plugin,'document',p_document));
    perform weft.close_attempt_row(fact);
    done:=true;
  end if;
  return jsonb_build_object('expires',live,'done',done);
end $$;
revoke all on function weft.personal_document_link(uuid,uuid,text,bytea) from public;
grant execute on function weft.personal_document_link(uuid,uuid,text,bytea) to weft_business;

-- The document of a link, for whoever has it. One statement, so the link, the consent and the
-- content are of the same moment. It tells nothing about the contact, and leaves no trace.
create function weft.personal_document_linked(p_digest bytea) returns table(content text,template text)
language sql volatile security definer set search_path='' as $$
  select d.content,t.body from weft.personal_document_links l
    join weft.personal_documents d on d.company_id=l.company_id and d.id=l.document
    join weft.personal_document_templates t on t.company_id=d.company_id and t.id=d.template
    join weft.plugins p on p.company_id=d.company_id and p.id=d.installation
    where l.company_id=weft.require_company() and l.digest=p_digest and l.expires_at>clock_timestamp()
      and p.state in ('enabled','disabled') and weft.personal_document_settled(d)
$$;
revoke all on function weft.personal_document_linked(bytea) from public;
grant execute on function weft.personal_document_linked(bytea) to weft_business;

-- A link goes with its document. These events leave the document and close the link, each in its
-- own transaction: a merge or its undoing, the removal of the plugin, and an erasure of the
-- purpose that waits for a review. A decision to keep the document does not open the link again.
create function weft.personal_document_link_close() returns trigger
language plpgsql security definer set search_path='' as $$
declare was jsonb:=to_jsonb(old); is_now jsonb:=to_jsonb(new);
begin
  if weft.current_company_id() is distinct from new.company_id then return null; end if;
  delete from weft.personal_document_links l using weft.personal_documents d
    where l.company_id=new.company_id and d.company_id=l.company_id and d.id=l.document
      and case tg_table_name
        when 'plugins' then d.installation=new.id
        when 'contacts' then d.contact in (select weft.consent_merge_tree(x)
          from (values(new.id),((was->>'merged_into')::uuid),((is_now->>'merged_into')::uuid)) v(x) where x is not null)
        else d.installation=(is_now->>'plugin')::uuid and d.purpose=is_now->>'purpose'
          and d.contact in (select weft.consent_merge_tree((is_now->>'subject_id')::uuid)) end;
  return null;
end $$;
revoke all on function weft.personal_document_link_close() from public;
create trigger personal_document_link_merge after update of merged_into on weft.contacts
  for each row when (old.merged_into is distinct from new.merged_into)
  execute function weft.personal_document_link_close();
create trigger personal_document_link_plugin after update of state on weft.plugins
  for each row when (new.state='uninstalled_retained')
  execute function weft.personal_document_link_close();
create trigger personal_document_link_purpose after insert or update of status on weft.purpose_erasures
  for each row execute function weft.personal_document_link_close();

-- After a restore a link that was closed or replaced meanwhile would live again, and nobody can
-- say which. All are closed. Run by replayRights with the processes stopped.
create function weft.personal_document_links_restored() returns void
language sql volatile set search_path='' as $$
  delete from weft.personal_document_links where company_id=weft.require_company()
$$;
revoke all on function weft.personal_document_links_restored() from public;

-- The export of the person says when a link was made, renewed and closed, beside the prints.
drop index weft.audit_facts_document_prints;
create index audit_facts_document_events on weft.audit_facts (company_id,id)
  where action_id in ('core.plugin.document.printed','core.plugin.document.link_make',
    'core.plugin.document.link_renew','core.plugin.document.link_close');
create or replace function weft.personal_document_export(people uuid[]) returns jsonb
language sql stable set search_path='' as $$
  with events as (select c.body->>'document' as document,jsonb_agg(jsonb_build_object(
      'event',substr(f.action_id,length('core.plugin.document.')+1),'at',f.occurred_at) order by f.occurred_at,f.id) as list
    from weft.audit_facts f join weft.audit_content c on c.company_id=f.company_id and c.fact_id=f.id
    where f.company_id=weft.require_company() and f.action_id in ('core.plugin.document.printed',
      'core.plugin.document.link_make','core.plugin.document.link_renew','core.plugin.document.link_close') group by 1)
  select coalesce(jsonb_agg(jsonb_build_object('id',d.id)||case when weft.personal_document_settled(d) then
      jsonb_build_object('title',d.title,'lang',d.lang,'created',d.created_at,'content',d.content,
        'template',t.body,'events',coalesce(e.list,'[]')) else '{}' end order by d.created_at,d.id),'[]')
    from weft.personal_documents d
      join weft.personal_document_templates t on t.company_id=d.company_id and t.id=d.template
      left join events e on e.document=d.id::text
    where d.company_id=weft.require_company() and d.contact=any(people)
$$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
    grant_resource,grant_operation,grant_fields)
  select 'core.plugin.document.link_'||act,1,'contact','{}',365,'contact','update','{notes}'
    from unnest(array['make','renew','close']) act;
