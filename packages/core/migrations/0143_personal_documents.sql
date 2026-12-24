-- SPDX-License-Identifier: AGPL-3.0-only
-- A personal document: one finished page about one person that an interactive operation of a
-- plugin made. The host checked the content against its closed lists and froze it. It never
-- changes: a correction is a new document. It lives as long as the consent it was made with.
create table weft.personal_document_templates (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  installation uuid not null,
  -- The checked style, the fonts and the fixed drawings of the package. No data of a person.
  body text not null check (octet_length(body)<=524288),
  digest bytea not null check (octet_length(digest)=32),
  primary key (id),
  unique (company_id,id),
  unique (company_id,installation,digest),
  foreign key (company_id,installation) references weft.plugins(company_id,id) on delete cascade
);
create table weft.personal_documents (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  installation uuid not null,
  -- The contact it was made for. A merge leaves it here, and a reader follows the merge.
  contact uuid not null,
  template uuid not null,
  document text not null check (octet_length(document)<=40),
  title jsonb not null,
  version text not null,
  purpose text not null,
  lang text not null check (lang in ('en','it')),
  content text not null check (octet_length(content)<=262144),
  person uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (id),
  unique (company_id,id),
  foreign key (company_id,installation) references weft.plugins(company_id,id) on delete cascade,
  foreign key (company_id,template) references weft.personal_document_templates(company_id,id) on delete cascade,
  foreign key (company_id,contact) references weft.contacts(company_id,id) on delete cascade
);
create index personal_documents_contact on weft.personal_documents(company_id,contact);
create index personal_documents_purpose on weft.personal_documents(company_id,installation,purpose);
alter table weft.personal_document_templates enable row level security;
alter table weft.personal_document_templates force row level security;
create policy personal_document_templates_tenant on weft.personal_document_templates
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());
alter table weft.personal_documents enable row level security;
alter table weft.personal_documents force row level security;
create policy personal_documents_tenant on weft.personal_documents
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

create function weft.personal_document_frozen() returns trigger
language plpgsql set search_path='' as $$
begin raise exception 'a personal document never changes' using errcode='42501'; end $$;
revoke all on function weft.personal_document_frozen() from public;
create trigger frozen before update on weft.personal_document_templates
  for each row execute function weft.personal_document_frozen();
create trigger frozen before update on weft.personal_documents
  for each row execute function weft.personal_document_frozen();
create trigger rights_guard before insert on weft.personal_documents
  for each row execute function weft.guard_erased('contact');
create trigger rights_lock before insert or update or delete on weft.personal_documents
  for each statement execute function weft.rights_write_lock();

-- Saves the document of the call that weft.interactive_check opened in this transaction. The
-- check has just proved the person, the plugin, the consent and the key, and its locks stay.
create function weft.personal_document_save(p_token bytea,p_plugin text,p_target uuid,p_id uuid,p_template text,
  p_lang text,p_content text) returns text
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  ctx weft.plugin_contexts; card weft.plugins; action jsonb; heading jsonb; template uuid;
  fact uuid:=gen_random_uuid();
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,null,true);
  if ctx.id is null or ctx.commit_xact is distinct from pg_current_xact_id() then
    return 'denied'; end if;
  select p.* into card from weft.plugins p where p.company_id=company and p.plugin_id=p_plugin;
  action := weft.interactive_action(card.manifest,ctx.interactive);
  select d->'title' into heading from jsonb_array_elements(card.manifest->'personalDocuments') d
    where d->>'id'=action->>'document';
  if heading is null or not action ? 'purpose' then return 'denied'; end if;
  if (select count(*) from weft.personal_documents d where d.company_id=company
      and d.contact in (select weft.consent_merge_tree(p_target)))>=20 then
    return 'limit'; end if;
  insert into weft.personal_document_templates(company_id,installation,body,digest)
    values(company,card.id,p_template,sha256(convert_to(p_template,'UTF8')))
    on conflict (company_id,installation,digest) do nothing;
  select t.id into strict template from weft.personal_document_templates t where t.company_id=company
    and t.installation=card.id and t.digest=sha256(convert_to(p_template,'UTF8'));
  insert into weft.personal_documents(company_id,id,installation,contact,template,document,title,version,purpose,lang,content,person)
    values(company,p_id,card.id,p_target,template,action->>'document',heading,card.manifest->>'version',
      action->>'purpose',p_lang,p_content,viewer);
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.document.created',1,
    'contact',p_target,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.plugin.document.created',1,
    'contact',p_target,jsonb_build_object('plugin_id',p_plugin,'document',p_id));
  perform weft.close_attempt_row(fact);
  perform weft.interactive_leave(ctx.id);
  return 'saved';
end $$;
revoke all on function weft.personal_document_save(bytea,text,uuid,uuid,text,text,text) from public;
grant execute on function weft.personal_document_save(bytea,text,uuid,uuid,text,text,text) to weft_business;

-- weft.consent_status says yes only while the plugin is on. A document outlives that: switching
-- the plugin off is not a decision of the person. This asks the same of the same records.
create function weft.personal_document_consent(c uuid,p weft.plugins,k text) returns boolean
language sql stable set search_path='' as $$
  select case when p.state='enabled' then weft.consent_status(c,p,k)='yes' else
    not exists(select from weft.consent_refusals r where r.company_id=p.company_id and r.plugin=p.id
      and r.subject=c and r.purpose=k)
    and exists(select from weft.plugin_company_records st
      join weft.plugin_company_records proof on proof.company_id=st.company_id and proof.plugin=p.id
      cross join lateral (select p.manifest#>'{data,consentEvidence}' e) spec
      cross join lateral (select e->'fields' f) mapping
      where st.company_id=p.company_id and st.plugin=p.id and st.resource=e->>'state' and proof.resource=e->>'proof'
        and (e->'purposes') ? k and st.value->(f->>'purpose')=to_jsonb(k)
        and st.value->(f->>'proofRef')=to_jsonb(proof.record_key)
        and st.value->(f->>'revoked')='false'::jsonb
        and (not f ? 'revokedAt' or coalesce(st.value->(f->>'revokedAt'),'null')='null')
        and 2=(select count(*) from weft.record_subjects s where s.company_id=st.company_id
          and s.kind='plugin' and s.record_id in (st.id,proof.id) and s.subject_id=c and s.ended_at is null)
        and not weft.withdrawn_by_others(st.id,c)
        and not exists(select from weft.consent_receipts r where r.company_id=st.company_id
          and (r.proof=proof.id or r.state=st.id)
          and (weft.rights_pending(r.subject) or weft.rights_pending(r.responder) or r.subject<>c
            or r.state<>st.id or r.proof<>proof.id or st.version<>1 or proof.version<>1
            or r.majority<=weft.tax_company_date(statement_timestamp()))))
    end
$$;
revoke all on function weft.personal_document_consent(uuid,weft.plugins,text) from public;

-- What holds for the people of a document, whoever asks: the consent it was made with is live,
-- the contact that remains after a merge did not say no, and nothing about them waits for an
-- erasure or for a review.
create function weft.personal_document_settled(d weft.personal_documents) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.contacts c join weft.plugins p on p.company_id=c.company_id and p.id=d.installation
    where c.company_id=d.company_id and c.id=weft.conversation_contact(d.contact) and c.erased_at is null
      and weft.personal_document_consent(d.contact,p,d.purpose)
      and (c.id=d.contact or weft.consent_status(c.id,p,d.purpose) not in ('no','revoked'))
      and not exists(select from weft.consent_merge_tree(c.id) t(id)
        where weft.consent_pending(t.id) or weft.purpose_erasure_blocks(t.id,p.id,d.purpose)))
$$;
revoke all on function weft.personal_document_settled(weft.personal_documents) from public;

-- Who may read one: the rights of the operation that made it, on the contact that shows it now.
create function weft.personal_document_allowed(viewer uuid,d weft.personal_documents) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.contacts c where c.company_id=d.company_id
      and c.id=weft.conversation_contact(d.contact) and weft.company_contact_allowed(viewer,c,true,false))
    -- A merge hides nothing and shows nothing: each absorbed contact keeps its own branch.
    and not exists(select from weft.contacts c where c.company_id=d.company_id
      and c.id in (select weft.consent_merge_tree(d.contact)) and d.contact=any(weft.purpose_tree(c.id))
      and (c.site_id=any(weft.person_sites(viewer))) is not true)
$$;
revoke all on function weft.personal_document_allowed(uuid,weft.personal_documents) from public;

-- A plugin that is off or was updated takes nothing away. One that was removed closes the page.
create function weft.personal_document_open(viewer uuid,d weft.personal_documents) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.plugins p where p.company_id=d.company_id and p.id=d.installation
      and p.state in ('enabled','disabled'))
    and weft.personal_document_allowed(viewer,d) and weft.personal_document_settled(d)
$$;
revoke all on function weft.personal_document_open(uuid,weft.personal_documents) from public;

-- One statement each, so the right and the content are of the same moment.
create function weft.personal_documents_of(p_contact uuid)
returns table(id uuid,plugin_id text,document text,title jsonb,lang text,created_at timestamptz)
language sql volatile security definer set search_path='' as $$
  select d.id,p.plugin_id,d.document,d.title,d.lang,d.created_at
    from (select weft.require_web_credential() viewer) v cross join weft.personal_documents d
      join weft.plugins p on p.company_id=d.company_id and p.id=d.installation
    where d.company_id=weft.require_company() and d.contact in (select weft.consent_merge_tree(p_contact))
      and weft.conversation_contact(d.contact)=p_contact and weft.personal_document_open(v.viewer,d)
    order by d.created_at desc,d.id
$$;
revoke all on function weft.personal_documents_of(uuid) from public;
grant execute on function weft.personal_documents_of(uuid) to weft_business;

create function weft.personal_document_read(p_document uuid)
returns table(contact uuid,lang text,content text,template text)
language sql volatile security definer set search_path='' as $$
  select weft.conversation_contact(d.contact),d.lang,d.content,t.body
    from (select weft.require_web_credential() viewer) v cross join weft.personal_documents d
      join weft.personal_document_templates t on t.company_id=d.company_id and t.id=d.template
    where d.company_id=weft.require_company() and d.id=p_document and weft.personal_document_open(v.viewer,d)
$$;
revoke all on function weft.personal_document_read(uuid) from public;
grant execute on function weft.personal_document_read(uuid) to weft_business;

-- Deletes the documents of one person, of everything or of one purpose of one plugin. Merged
-- contacts are one person here, as they are when a consent ends. An older copy can miss a merge or
-- its undoing, so the journal of the rights names each document that went. A replay does not follow
-- the merges of the copy. It deletes what the journal names and what is of that very contact, and
-- adds nothing to the journal.
create function weft.personal_document_forget(who uuid,p_installation uuid default null,p_purpose text default null)
returns void language plpgsql volatile set search_path='' as $$
declare gone uuid; replay boolean:=current_setting('weft.rights_replay',true) is not distinct from 'on';
begin
  for gone in delete from weft.personal_documents d where d.company_id=weft.require_company()
      and (d.contact=who or (not replay and d.contact in (select weft.consent_merge_tree(who))))
      and (p_installation is null or (d.installation=p_installation and d.purpose=p_purpose))
      returning d.id loop
    if not replay then perform weft.rights_append(9,gone); end if;
  end loop;
end $$;
revoke all on function weft.personal_document_forget(uuid,uuid,text) from public;

-- Operation 9 of the journal: one personal document is gone. Operations 7 and 8 look for the
-- entry that they follow, and pass over it.
alter table weft.person_rights drop constraint person_rights_operation_check;
alter table weft.person_rights add constraint person_rights_operation_check
  check (operation in (1,2,3,4,5,6,7,8,9));
do $$
declare body text:=pg_get_functiondef('weft.replay_right(uuid,bigint,integer,uuid)'::regprocedure);
  marker text:='where company_id=tenant and ordinal<at';
begin
  if (length(body)-length(replace(body,marker,'')))/length(marker)<>2 then
    raise exception 'missing rights replay'; end if;
  execute replace(body,marker,marker||' and operation<>9');
end $$;
alter function weft.replay_right(uuid,bigint,integer,uuid) rename to replay_right_before_documents;
create function weft.replay_right(event uuid,seq bigint,op integer,item uuid) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); ready boolean:=true;
begin
  if op=9 then
    perform weft.lock_team(tenant);
    insert into weft.person_rights(company_id,id,ordinal,operation,subject_id) values(tenant,event,seq,op,item);
    delete from weft.personal_documents where company_id=tenant and id=item;
  else
    perform set_config('weft.rights_replay','on',true);
    ready := weft.replay_right_before_documents(event,seq,op,item);
    perform set_config('weft.rights_replay','off',true);
  end if;
  return ready;
end $$;
revoke all on function weft.replay_right(uuid,bigint,integer,uuid) from public;

-- A withdrawal, live or replayed after a restore, deletes them in its own transaction.
create or replace function weft.withdraw_evidence(item uuid, health boolean) returns void
language plpgsql set search_path='' as $$
declare who uuid; people uuid[]; source record;
begin
  perform weft.lock_team(weft.require_company());
  people:=weft.purpose_state_withdrawers(item);
  -- With several people and no name, a review decides. Until then nobody opens the documents.
  if cardinality(people)>0 or not health then
    select s.plugin,s.value->>(p.manifest#>>'{data,consentEvidence,fields,purpose}') purpose into source
      from weft.plugin_company_records s join weft.plugins p on p.company_id=s.company_id and p.id=s.plugin
      where s.company_id=weft.require_company() and s.id=item;
    foreach who in array case when cardinality(people)>0 then people else weft.purpose_state_people(item) end loop
      perform weft.personal_document_forget(who,source.plugin,source.purpose);
    end loop;
  end if;
  if cardinality(people)=0 then people:=weft.purpose_state_people(item); end if;
  foreach who in array people loop
    perform weft.document_forget(who);
  end loop;
  perform weft.withdraw_before_documents(item,health);
end $$;

-- The request to erase a person deletes them at once, also when the rest waits for a review.
create or replace function weft.hold_subject(p_subject uuid) returns void
language plpgsql set search_path='' as $$
begin
  perform weft.personal_document_forget(p_subject);
  perform weft.document_forget(p_subject);
  perform weft.hold_subject_before_documents(p_subject);
end $$;

-- An erasure of one purpose can start without a withdrawal: the owner asks for it, or a person
-- says no. A refusal without an erasure counts too.
create function weft.personal_document_purpose_end() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if weft.current_company_id()=new.company_id then
    perform weft.personal_document_forget((to_jsonb(new)->>tg_argv[0])::uuid,new.plugin,new.purpose);
  end if;
  return null;
end $$;
revoke all on function weft.personal_document_purpose_end() from public;
create trigger personal_document_purpose after insert or update of status on weft.purpose_erasures
  for each row when (new.status in ('queued','running'))
  execute function weft.personal_document_purpose_end('subject_id');
create trigger personal_document_refusal after insert or update of decided_at on weft.consent_refusals
  for each row execute function weft.personal_document_purpose_end('subject');

-- What a job knows when it starts. The proof is the one of a consent that may be used at that
-- moment: a decision that waits closes it too. An operation that makes a document can ask for three
-- names. Each is what the person who asks may read on the page of the contact, and `names` is null
-- when one of them is hidden. They come from the statement that proves the right and the consent.
-- The whole function is written again here, with the merged contacts that 0142 put into it.
create or replace function weft.interactive_start(p_token bytea,p_plugin text,p_target uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return null; end if;
  select jsonb_build_object('site',c.site_id,'mergedFrom',weft.merged_from(ctx),'proof',held.proof)||case when held.named
      then jsonb_build_object('names',case when shown.contact is not null and shown.site is not null
        and shown.operator is not null then to_jsonb(shown) end)
      else '{}' end into answer
    from weft.contacts c
      cross join lateral (select weft.site_name_for(ctx.person,c.site_id) site,
        weft.person_name_for(ctx.person,ctx.person) operator,
        case when 'name'=any(weft.visible_fields(ctx.person,'contact',c.id,array[c.site_id],c.assignee))
          then c.name end contact) shown
      left join lateral (
        select jsonb_build_object('key',proof.record_key,'evidence',evidence) proof,
          a ? 'document' and a->'names'='true' named from weft.plugins p
          cross join lateral weft.interactive_action(p.manifest,ctx.interactive) a
          cross join lateral (select p.manifest#>'{data,consentEvidence}' e) spec
          join weft.record_subjects l on l.company_id=p.company_id and l.kind='plugin' and l.subject_id=p_target
          join weft.plugin_company_records state on state.company_id=p.company_id and state.plugin=p.id
            and state.id=l.record_id and state.resource=e->>'state'
          join weft.plugin_company_records proof on proof.company_id=p.company_id and proof.plugin=p.id
            and proof.resource=e->>'proof' and proof.record_key=state.value->>(e#>>'{fields,proofRef}')
          cross join lateral jsonb_build_object('state',state.id,'version',state.version,
            'proof',proof.id,'proofVersion',proof.version) evidence
          where p.company_id=ctx.company_id and p.plugin_id=p_plugin
            and weft.consent_live(p_token,p_plugin,p_target,p_target,a->>'purpose')='yes'
            and weft.valid_evidence(p_target,a->>'purpose',evidence)
          order by proof.record_key collate "C",state.id limit 1) held on true
    where ctx.person=weft.require_web_credential() and c.company_id=ctx.company_id and c.id=p_target
      and (weft.plugin_context_for(p_token,ctx.person,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is not null;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;

-- The page of a personal document for the people of the company: is it still open, has it
-- been sent to print, what does the person receive in an export, and how many go with a plugin.

-- One statement decides, and gives back whether the page may stay or print. A question to print
-- leaves a fact without content on the contact that shows the document now: after a merge nobody may act
-- on the other one. The fact names the document, so its history stays whole.
create function weft.personal_document_use(p_document uuid,p_contact uuid,p_print boolean) returns boolean
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  plugin text; fact uuid:=gen_random_uuid();
begin
  select p.plugin_id into plugin from weft.personal_documents d
    join weft.plugins p on p.company_id=d.company_id and p.id=d.installation
    where d.company_id=company and d.id=p_document and weft.conversation_contact(d.contact)=p_contact
      and weft.personal_document_open(viewer,d);
  if not found then return false; end if;
  if p_print then
    perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.document.printed',1,
      'contact',p_contact,'plugin_actions',30);
    perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.plugin.document.printed',1,
      'contact',p_contact,jsonb_build_object('plugin_id',plugin,'document',p_document));
    perform weft.close_attempt_row(fact);
  end if;
  return true;
end $$;
revoke all on function weft.personal_document_use(uuid,uuid,boolean) from public;
grant execute on function weft.personal_document_use(uuid,uuid,boolean) to weft_business;

-- How many documents of people each plugin holds, for the warning before its removal.
create function weft.personal_document_counts() returns table(plugin_id text,documents integer)
language plpgsql stable security definer set search_path='' as $$
begin
  if not weft.can_manage_plugins(weft.require_full_person()) then
    raise exception 'plugin management right required' using errcode='42501';
  end if;
  return query select p.plugin_id,count(*)::integer from weft.personal_documents d
    join weft.plugins p on p.company_id=d.company_id and p.id=d.installation
    where d.company_id=weft.require_company() group by p.plugin_id;
end $$;
revoke all on function weft.personal_document_counts() from public;
grant execute on function weft.personal_document_counts() to weft_business;

-- Removes a plugin that holds as many documents as the person accepted to lose, and no other
-- number. The team lock comes first, as when a document is saved, so none comes in between. It is
-- the only road: the older function accepts none, so it removes no plugin that holds documents.
alter function weft.plugin_change(text,text) rename to plugin_change_before_documents;
revoke all on function weft.plugin_change_before_documents(text,text) from weft_business;
create function weft.personal_document_remove(p_plugin text,p_accepted integer) returns text
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.require_company();
begin
  perform weft.lock_team(company);
  if weft.can_manage_plugins(weft.require_open_session()) and p_accepted is distinct from (
    select count(*)::integer from weft.personal_documents d
      join weft.plugins p on p.company_id=d.company_id and p.id=d.installation
      where d.company_id=company and p.plugin_id=p_plugin and p.state<>'uninstalled_retained') then
    return 'documents'; end if;
  return weft.plugin_change_before_documents('uninstall',p_plugin);
end $$;
revoke all on function weft.personal_document_remove(text,integer) from public;
grant execute on function weft.personal_document_remove(text,integer) to weft_business;
create function weft.plugin_change(p_operation text,p_plugin_id text) returns text
language sql volatile security definer set search_path='' as $$
  select case when p_operation='uninstall' then weft.personal_document_remove(p_plugin_id,0)
    else weft.plugin_change_before_documents(p_operation,p_plugin_id) end
$$;
revoke all on function weft.plugin_change(text,text) from public;
grant execute on function weft.plugin_change(text,text) to weft_business;

-- A print is looked up by its document: a merge can have put it on another contact.
create index audit_facts_document_prints on weft.audit_facts (company_id,id)
  where action_id='core.plugin.document.printed';

-- What a person receives: each document as it was frozen, when it was made and when a print was
-- asked. No name of who did it, as in the other parts of an export. A document that waits for a
-- review has no content here, only its place. The removal of the plugin is not a decision of the
-- person, so it takes nothing away from this copy.
create function weft.personal_document_export(people uuid[]) returns jsonb
language sql stable set search_path='' as $$
  with prints as (select c.body->>'document' as document,array_agg(f.occurred_at order by f.occurred_at,f.id) as times
    from weft.audit_facts f join weft.audit_content c on c.company_id=f.company_id and c.fact_id=f.id
    where f.company_id=weft.require_company() and f.action_id='core.plugin.document.printed' group by 1)
  select coalesce(jsonb_agg(jsonb_build_object('id',d.id)||case when weft.personal_document_settled(d) then
      jsonb_build_object('title',d.title,'lang',d.lang,'created',d.created_at,'content',d.content,
        'template',t.body,'printed',coalesce(p.times,'{}')) else '{}' end order by d.created_at,d.id),'[]')
    from weft.personal_documents d
      join weft.personal_document_templates t on t.company_id=d.company_id and t.id=d.template
      left join prints p on p.document=d.id::text
    where d.company_id=weft.require_company() and d.contact=any(people)
$$;
revoke all on function weft.personal_document_export(uuid[]) from public;

-- The host builds the files after the export was read. This is asked when they are ready: for
-- each document that is still there and still in reach, whether its content may leave. Null when
-- the person may not export this contact any more.
create function weft.personal_document_export_live(p_subject uuid,p_documents uuid[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  if weft.person_request(p_subject,'check') is null then return null; end if;
  return (select coalesce(jsonb_object_agg(d.id,weft.personal_document_settled(d)),'{}')
    from weft.personal_documents d where d.company_id=weft.require_company() and d.id=any(p_documents)
      and weft.conversation_contact(d.contact)=p_subject and weft.personal_document_allowed(viewer,d));
end $$;
revoke all on function weft.personal_document_export_live(uuid,uuid[]) from public;
grant execute on function weft.personal_document_export_live(uuid,uuid[]) to weft_business;

-- The export holds the documents for an owner who may read the notes, as the page does. Without
-- that right, or while a document waits for a review, it says that it is not whole.
do $$
declare body text:=pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure); change record;
begin
  for change in select * from (values
    ($old$covers:=weft.web_covers(visible);$old$,
     $new$covers:=weft.web_covers(visible);
  review:=review or exists(select from weft.personal_documents d where d.company_id=tenant and d.contact=any(visible)
      and not (coalesce('notes'=any(fields),false) and weft.personal_document_settled(d)));$new$),
    ($old$'merged',array(select$old$,
     $new$'personalDocuments',case when 'notes'=any(fields) then weft.personal_document_export(visible) else '[]'::jsonb end,
    'merged',array(select$new$)) v(marker,replacement)
  loop
    if (length(body)-length(replace(body,change.marker,'')))/length(change.marker)<>1 then
      raise exception 'missing person rights handler'; end if;
    body:=replace(body,change.marker,change.replacement);
  end loop;
  execute body;
end $$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
    grant_resource,grant_operation,grant_fields)
  values('core.plugin.document.created',1,'contact','{}',365,'contact','update','{notes}'),
    ('core.plugin.document.printed',1,'contact','{}',365,'contact','read','{notes}');
