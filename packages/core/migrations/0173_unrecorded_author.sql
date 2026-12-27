-- SPDX-License-Identifier: AGPL-3.0-only
-- An older system does not always say who wrote a note, who had a task or who changed a status. An
-- import now says so with a field of its own, and Weft keeps the hole instead of a false name. Only
-- an imported row may have it: what a person writes in Weft always has its author.

-- A note did not say that it was imported. The notes imported before this version keep an empty
-- receipt: they all have their author, so nothing needs to know.
alter table weft.notes
  add column receipt_id uuid,
  add constraint notes_receipt foreign key (company_id,receipt_id) references weft.import_records(company_id,id),
  alter column author drop not null,
  add constraint notes_author_recorded check (author is not null or receipt_id is not null);

-- A call and an appointment close with an outcome, a task when it is done. What is still to do
-- needs somebody who does it.
alter table weft.activities
  alter column created_by drop not null,
  alter column assignee drop not null,
  add constraint activities_author_recorded check (created_by is not null or receipt_id is not null),
  add constraint activities_assignee_recorded check (assignee is not null or (receipt_id is not null
    and (calendar_cancelled or case when kind='task' then completed else outcome_code is not null end)));

alter table weft.contact_status_changes
  alter column changed_by drop not null,
  add constraint contact_status_changes_author_recorded check (changed_by is not null or receipt_id is not null);

-- True when the row declares that the value is not recorded. A row that says it in another way, or
-- that gives the value too, is refused. A row that says nothing keeps the rules of before.
create function weft.import_unrecorded(p_row jsonb,p_value text,p_declared text) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if not p_row ? p_declared then return false; end if;
  if p_row->p_declared<>'true' or p_row ? p_value then
    raise exception 'invalid import declaration' using errcode='22023';
  end if;
  return true;
end $$;
revoke all on function weft.import_unrecorded(jsonb,text,text) from public;

do $patch$
declare c record; body text;
begin
  for c in select * from (values
    ('import_timeline(uuid,bytea,text,text,text,integer,jsonb)','  receipt uuid;
begin','  receipt uuid;
  cancelled boolean := false;
  unassigned boolean;
begin'),
    ('import_timeline(uuid,bytea,text,text,text,integer,jsonb)','or author is null
     or weft.import_person_in_company(tenant,author,null) is not true or contact is null','or contact is null
     or (not weft.import_unrecorded(p_row,''authorId'',''authorNotRecorded'')
       and weft.import_person_in_company(tenant,author,null) is not true)'),
    ('import_timeline(uuid,bytea,text,text,text,integer,jsonb)','    if weft.import_person_in_company(tenant,assignee,site) is not true
','    if p_row ? ''cancelled'' then
      if jsonb_typeof(p_row->''cancelled'')<>''boolean'' then
        raise exception ''invalid historical activity'' using errcode=''22023'';
      end if;
      cancelled := (p_row->>''cancelled'')::boolean;
    end if;
    -- What was cancelled did not happen, so it is not done and has no outcome.
    if cancelled and ((p_row->>''completed'')::boolean or outcome_key is not null) then
      raise exception ''invalid historical activity'' using errcode=''22023'';
    end if;
    unassigned := weft.import_unrecorded(p_row,''assignee'',''assigneeNotRecorded'');
    if unassigned and not (cancelled or case when p_row->>''activityKind''=''task''
        then (p_row->>''completed'')::boolean is true else outcome_key is not null end) then
      raise exception ''an open activity needs an assignee'' using errcode=''22023'';
    end if;
    if (not unassigned and weft.import_person_in_company(tenant,assignee,site) is not true)
'),
    ('import_timeline(uuid,bytea,text,text,text,integer,jsonb)','receipt_id,deadline_date,starts_on,ends_on)','receipt_id,deadline_date,starts_on,ends_on,calendar_cancelled)'),
    ('import_timeline(uuid,bytea,text,text,text,integer,jsonb)','receipt,due,first_day,last_day);','receipt,due,first_day,last_day,cancelled);'),
    ('import_timeline(uuid,bytea,text,text,text,integer,jsonb)','  elsif item_kind=''status_change'' then
','  elsif item_kind=''status_change'' then
    if p_row ?| array[''cancelled'',''assigneeNotRecorded''] then
      raise exception ''invalid timeline import'' using errcode=''22023'';
    end if;
'),
    -- Only a note may be without its author. The rows of a plugin keep the rule of before.
    ('import_subject_base(uuid,bytea,text,text,text,integer,jsonb)','or author is null
     or weft.import_person_in_company(tenant,author,null) is not true then','or (item_kind is distinct from ''note'' and p_row ? ''authorNotRecorded'')
     or (not weft.import_unrecorded(p_row,''authorId'',''authorNotRecorded'')
       and weft.import_person_in_company(tenant,author,null) is not true) then'),
    -- What only an activity can declare is a mistake here. It stops before the row has a receipt.
    ('import_subject_base(uuid,bytea,text,text,text,integer,jsonb)','    return jsonb_build_object(''outcome'',''conflict'');
  end if;
','    return jsonb_build_object(''outcome'',''conflict'');
  end if;
  if p_row ?| array[''cancelled'',''assigneeNotRecorded''] then
    raise exception ''invalid subject import'' using errcode=''22023'';
  end if;
'),
    -- The note names its receipt, so the receipt comes first.
    ('import_subject_base(uuid,bytea,text,text,text,integer,jsonb)','  elsif item_kind=''note'' then
    insert into weft.notes(company_id,id,contact_id,body,author,created_at)
      values(tenant,item,contact,p_row->>''body'',author,instant);
  else
','  elsif item_kind is distinct from ''note'' then
'),
    ('import_subject_base(uuid,bytea,text,text,text,integer,jsonb)','  if not standalone then perform weft.bind_subjects(item_kind,item,contact,p_row->''policy'',true); end if;
',''),
    ('import_subject_base(uuid,bytea,text,text,text,integer,jsonb)','returning id into receipt;
','returning id into receipt;
  if item_kind=''note'' then
    insert into weft.notes(company_id,id,contact_id,body,author,created_at,receipt_id)
      values(tenant,item,contact,p_row->>''body'',author,instant,receipt);
  end if;
  if not standalone then perform weft.bind_subjects(item_kind,item,contact,p_row->''policy'',true); end if;
'),
    -- A name that is missing because the reader may not see it stays apart from one nobody wrote.
    ('activity_projection_base(weft.activities,uuid,text)','    ) || case when p_activity.kind = ''task''','    ) || case when p_activity.assignee is null then ''{"assigneeNotRecorded":true}''::jsonb else ''{}''::jsonb end
      || case when p_activity.kind = ''task'''),
    ('activity_projection_details(weft.activities,uuid,text)','r.original_author),''originalOccurredAt'',r.original_created_at)
','r.original_author),''originalOccurredAt'',r.original_created_at)
        || case when p_activity.created_by is null then ''{"originalAuthorNotRecorded":true}''::jsonb else ''{}''::jsonb end
'),
    -- The digests of the merges made before this version do not know the new column of the notes.
    ('merge_move_digest(text,uuid)','pg_catalog.to_jsonb(n) into','pg_catalog.to_jsonb(n) - ''receipt_id'' into'),
    ('history_merge_state(uuid,uuid,uuid)','jsonb_agg(to_jsonb(n) order','jsonb_agg(to_jsonb(n) - ''receipt_id'' order'),
    -- An imported task that was cancelled is history. A call and an appointment already refuse.
    ('contact_change_task(uuid,uuid,text,uuid,uuid,text,text,uuid)','else active_revision is distinct from p_revision end','else active_revision is distinct from p_revision or prior.calendar_cancelled end'),
    ('contact_activities_for(uuid,uuid,text)','where can_add and (s.a).kind = ''task''','where can_add and weft.activity_live(s.a) and (s.a).kind = ''task'''),
    -- The undo of a reassignment gives a closed task back to nobody.
    ('contact_change_task(uuid,uuid,text,uuid,uuid,text,text,uuid)','       and not weft.activity_assignee_allowed(person, replacement.assignee)','       and replacement.assignee is not null
       and not weft.activity_assignee_allowed(person, replacement.assignee)'),
    ('history_inverse_s19(uuid,weft.audit_facts)','if replacement.id is not null and replacement.assignee is distinct','if replacement.assignee is not null and replacement.assignee is distinct'),
    -- Google Calendar reads a cancellation only to settle the event it has. An imported one without
    -- an event never had one. What a person cancels in Weft stays in the feed as before.
    ('calendar_items(uuid)',' and a.outcome_code is null and c.merged_into is null',' and a.outcome_code is null and c.merged_into is null
 and (a.receipt_id is null or weft.activity_live(a) or a.id::text in (select l.value->>''item''
 from weft.calendar_accounts k cross join lateral jsonb_each(k.links) l
 where k.company_id=weft.require_company() and k.person=p))'),
    -- The Agenda of a shop shows the work of everybody, so also what has no assignee. In the one of
    -- a person p_site is null, and the condition disappears from the plan.
    ('agenda_for(date,uuid,uuid)','a.id=p_after and a.assignee=any(people)','a.id=p_after and (a.assignee=any(people) or (p_site is not null and a.assignee is null))'),
    ('agenda_for(date,uuid,uuid)','a.company_id=company and a.assignee=any(people)','a.company_id=company and (a.assignee=any(people) or (p_site is not null and a.assignee is null))'),
    ('agenda_days(date,date,boolean,uuid)','a.assignee = any (people)','(a.assignee = any (people) or (p_site is not null and a.assignee is null))')
  ) v(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'Unexpected text in %: %',c.fn,c.was; end if;
    execute replace(body,c.was,c.now);
  end loop;
end $patch$;
