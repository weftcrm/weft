-- SPDX-License-Identifier: AGPL-3.0-only
-- The page of a personal document (0136) for the people of the company: is it still open, has it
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
    ($old$d.company_id=tenant and d.contact=any(visible));$old$,
     $new$d.company_id=tenant and d.contact=any(visible)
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
  values('core.plugin.document.printed',1,'contact','{}',365,'contact','read','{notes}');
