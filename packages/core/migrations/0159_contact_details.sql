-- SPDX-License-Identifier: AGPL-3.0-only
-- A person corrects the data of a contact: its name, whether it is a person or a company, its
-- source, its address, its email addresses and its phone numbers. One save is one call. What a
-- changed or removed number or address was used for follows below: an opt-out stays with the
-- person, and nothing more goes to the old number.

-- The person rights of a save depend on what it changes, so the registry names the field that a
-- contact always has and weft.audit_admitted_person asks for any of the five. weft.contact_change_details
-- then asks for each changed field.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  values('core.contact.details_changed',1,'contact','{}',365,'contact','update','{name}',true);

-- The fields of a contact that a person reads and changes. Person or company goes with the name.
create function weft.contact_details_open(p_person uuid,c weft.contacts) returns text[]
language sql stable set search_path='' as $$
  select array(select f from unnest('{name,source,address,email,phone}'::text[]) f
    where c.id is not null and c.merged_into is null and c.erased_at is null
      and f=any(weft.visible_fields(p_person,'contact',c.id,array[c.site_id],c.assignee))
      and weft.grant_covers(p_person,'contact','update',array[f],c.id,array[c.site_id],c.assignee))
$$;

-- Inside weft.audit_admitted, which first refuses an assistant (0053).
alter function weft.audit_admitted_person(text,text,text,integer,text,uuid) rename to audit_admitted_before_details;
create function weft.audit_admitted_person(p_actor_kind text,p_actor_name text,p_action_id text,p_action_version integer,
  p_target_kind text,p_target_id uuid) returns weft_meta.actions language plpgsql stable set search_path='' as $$
declare registered weft_meta.actions; c weft.contacts;
begin
  if p_action_id is distinct from 'core.contact.details_changed' then
    return weft.audit_admitted_before_details($1,$2,$3,$4,$5,$6);
  end if;
  registered:=weft.audit_registered($1,$2,$3,$4,$5,$6);
  select * into c from weft.contacts where company_id=weft.require_company() and id=p_target_id;
  if weft.proven_person()::text is distinct from p_actor_name
    or cardinality(weft.contact_details_open(weft.proven_person(),c))=0 then
    raise exception 'no role of the person changes the data of the contact' using errcode='42501';
  end if;
  return registered;
end $$;

-- Only a person has a family, gives a consent, signs a quote and owns a personal document or a
-- plugin sheet. While one of these exists the contact stays a person. Nothing needs a company.
create function weft.contact_kind_open(c weft.contacts) returns boolean
language sql stable set search_path='' as $$
  select c.kind='company' or not(
    exists(select from weft.contact_relations r join weft_meta.contact_relation_types t on t.key=r.type and t.people_only
      where r.company_id=c.company_id and c.id in(r.first_id,r.second_id))
    or exists(select from weft.consent_requests r where r.company_id=c.company_id and c.id in(r.subject,r.responder))
    or exists(select from weft.consent_receipts r where r.company_id=c.company_id and c.id in(r.subject,r.responder))
    or exists(select from weft.consent_refusals r where r.company_id=c.company_id and r.subject=c.id)
    or exists(select from weft.consent_declarations r where r.company_id=c.company_id and r.subject=c.id)
    or exists(select from weft.record_subjects r where r.company_id=c.company_id and r.subject_id=c.id
      and r.kind='plugin' and r.ended_at is null)
    or exists(select from weft.personal_documents d where d.company_id=c.company_id and d.contact=c.id)
    or exists(select from weft.quote_signing_requests q where q.company_id=c.company_id and q.signer_id=c.id
      and q.state<>'closed'))
$$;

-- What the form of the page offers. Null when it offers nothing.
create function weft.contact_details_for(p_contact uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('fields',o.fields,'kind',weft.contact_kind_open(c)) from weft.contacts c
    cross join lateral (select weft.contact_details_open(weft.require_full_person(),c) fields) o
    where c.company_id=weft.require_company() and c.id=p_contact and cardinality(o.fields)>0
$$;

create function weft.contact_detail_now(c weft.contacts,p_field text,p_channel uuid) returns text
language sql stable set search_path='' as $$
  select case p_field when 'kind' then c.kind when 'name' then c.name when 'source' then c.source
    when 'address' then c.address else (select a.value from weft.contact_channels a
      where a.company_id=c.company_id and a.contact_id=c.id and a.kind=p_field and a.id=p_channel) end
$$;

-- Writes the changes of one save, or none. Each names the old value that the person read. An
-- email address or a number is added without "from" and removed without "to". It keeps its "id"
-- and "at", its place, so two values can change place and the undo finds them again.
create function weft.contact_change_details(p_call uuid,p_contact uuid,p_changes jsonb) returns text[]
language plpgsql security definer set search_path='' as $$
declare
  company uuid:=weft.team_effect(p_call,'core.contact.details_changed','contact',p_contact);
  c weft.contacts; able text[]; x record; kept text[]:='{}';
begin
  select * into strict c from weft.contacts where company_id=company and id=p_contact for update;
  able:=weft.contact_details_open(weft.require_full_person(),c);
  if weft.rights_pending(c.id) then
    raise exception 'an erasure of the contact waits for a decision' using errcode='55006',constraint='held';
  end if;
  for x in select v.field,coalesce(v.id,gen_random_uuid()) id,v."from",v."to",coalesce(a.created_at,v.at,clock_timestamp()) at
      from jsonb_to_recordset(p_changes) v(field text,id uuid,"from" text,"to" text,at timestamptz)
      left join weft.contact_channels a on a.company_id=company and a.contact_id=p_contact and a.id=v.id loop
    if (case x.field when 'kind' then 'name' else x.field end=any(able)) is not true then
      raise exception 'the person does not change this field' using errcode='42501';
    end if;
    if weft.contact_detail_now(c,x.field,x.id) is distinct from x."from" then
      raise exception 'the contact changed meanwhile' using errcode='55006',constraint='changed';
    end if;
    case x.field
      when 'kind' then
        if not weft.contact_kind_open(c) then
          raise exception 'something of the contact needs a person' using errcode='55006',constraint='kind';
        end if;
        c.kind:=x."to";
      when 'name' then c.name:=x."to";
      when 'source' then c.source:=x."to";
      when 'address' then c.address:=x."to";
      else null;
    end case;
    kept:=kept||to_jsonb(x)::text;
  end loop;
  if kept='{}' then raise exception 'nothing to change' using errcode='22023'; end if;
  update weft.contacts set kind=c.kind,name=c.name,source=c.source,address=c.address
    where company_id=company and id=p_contact and (kind,name,source,address) is distinct from (c.kind,c.name,c.source,c.address);
  delete from weft.contact_channels a using unnest(kept) k
    where a.company_id=company and a.contact_id=p_contact and a.kind=k::jsonb->>'field' and a.id=(k::jsonb->>'id')::uuid;
  insert into weft.contact_channels(company_id,id,contact_id,kind,value,created_at)
    select company,(v->>'id')::uuid,p_contact,v->>'field',v->>'to',(v->>'at')::timestamptz
    from unnest(kept) k cross join lateral (select k::jsonb v) j where v->>'field' in('email','phone') and v->>'to' is not null;
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;

-- The undo puts the whole save back while each value is still the saved one. It is a new save by
-- the same function, which refuses it for the same reasons.
alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_before_details;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
declare c weft.contacts; able text[]; back jsonb;
begin
  if f.action_id is distinct from 'core.contact.details_changed' then
    return weft.history_before_details(p_person,f);
  end if;
  select * into c from weft.contacts where company_id=f.company_id and id=f.target_id;
  able:=weft.contact_details_open(p_person,c);
  select jsonb_agg(jsonb_build_object('field',v->'field','id',v->'id','from',v->'to','to',v->'from','at',v->'at')) into back
    from weft.audit_content a cross join lateral jsonb_array_elements_text(a.body->'previous') e(x)
      cross join lateral (select x::jsonb v) j
    where a.company_id=f.company_id and a.fact_id=f.id and a.expires_at>statement_timestamp()
    having bool_and(case v->>'field' when 'kind' then 'name' else v->>'field' end=any(able)
      and weft.contact_detail_now(c,v->>'field',(v->>'id')::uuid) is not distinct from v->>'to'
      and not exists(select from weft.contact_channels h where h.company_id=c.company_id and h.contact_id=c.id
        and h.kind=v->>'field' and h.value=v->>'from' and strpos(a.body->>'previous',h.id::text)=0));
  if f.outcome<>'succeeded' or back is null then return null; end if;
  return jsonb_build_object('source',f.action_id||'@1','action',f.action_id||'@1','kind','contact','id',c.id,
    'input',jsonb_build_object('changes',back));
end $$;

-- The history shows the old and the new value of each field that its reader reads.
alter function weft.record_history_for(text,uuid,uuid) rename to record_history_before_details;
revoke all on function weft.record_history_before_details(text,uuid,uuid) from weft_business,weft_assistant;
create function weft.record_history_for(p_kind text,p_record uuid,p_after uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb:=weft.record_history_before_details(p_kind,p_record,p_after); able text[];
begin
  if result is null or p_kind<>'contact' then return result; end if;
  able:=weft.history_record_fields(weft.require_full_person(),'contact',p_record,false);
  return jsonb_set(result,'{rows}',(
    select coalesce(jsonb_agg(case when a.body is null then r.item else r.item||jsonb_build_object('details',(
        select coalesce(jsonb_agg(v-'{id,at}'::text[] order by n),'[]')
        from jsonb_array_elements_text(a.body->'previous') with ordinality e(x,n) cross join lateral (select x::jsonb v) j
        where case v->>'field' when 'kind' then 'name' else v->>'field' end=any(able))) end order by r.ord),'[]')
    from jsonb_array_elements(result->'rows') with ordinality r(item,ord)
    left join weft.audit_content a on r.item->>'action'='core.contact.details_changed'
      and a.company_id=weft.require_company() and a.fact_id=(r.item->>'id')::uuid and a.expires_at>statement_timestamp()));
end $$;

-- The numbers a contact has had are kept since 0127. Of an address only the key of the opt-outs
-- (0107) stays: it says that the person refused it, and never what it was.
alter table weft.contacts add column former_mail bytea[] not null default '{}';

-- After a restore: the keys of the numbers the lost machine knew for a contact and the copy does
-- not. Null in added_at is a number from before this migration, which every backup of this release has.
alter table weft.contacts add column missing_phones bytea[] not null default '{}';
alter table weft.web_reminder_numbers add column added_at timestamptz;
alter table weft.web_reminder_numbers alter column added_at set default now();

-- The same number written in another way, also with 00 for +, is the same number.
create function weft.phone_digits(p_phone text) returns text
language sql immutable set search_path='' as $$
  select regexp_replace(regexp_replace(p_phone,'[^0-9]','','g'),'^00','')
$$;

-- A number the contact had and has no more.
create function weft.contact_phone_left(p_contact uuid,p_phone text) returns boolean
language sql stable set search_path='' as $$
  with tree as materialized (select weft.consent_merge_tree(weft.conversation_contact(p_contact)) id)
  select exists(select from weft.web_reminder_numbers n where n.company_id=weft.require_company()
      and weft.phone_digits(n.phone)=weft.phone_digits(p_phone) and n.contact_id in(select id from tree))
    and not exists(select from weft.contact_channels a where a.company_id=weft.require_company() and a.kind='phone'
      and a.contact_id in(select id from tree) and weft.phone_digits(a.value)=weft.phone_digits(p_phone))
$$;

-- An opt-out that the person gave on a number they had follows them to the numbers they have. As
-- in weft.wa_opposed, a newer resume from the number in use lifts a stop, never an objection.
create function weft.wa_opposed_before(p_contact uuid,p_peer text) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.web_reminder_numbers n join weft.wa_oppositions o on o.company_id=n.company_id
      and o.identity_key in(select weft.wa_related(n.company_id,'p:'||weft.phone_digits(n.phone)))
    where n.company_id=weft.require_company() and n.contact_id in(select weft.consent_merge_tree(weft.conversation_contact(p_contact)))
      and weft.contact_phone_left(p_contact,n.phone)
      and (o.manual or (o.stopped and not exists(select from weft.wa_oppositions d where d.company_id=n.company_id
        and d.identity_key=weft.wa_key(n.company_id,p_peer) and not d.stopped and d.changed>o.changed))))
$$;
create function weft.mail_opposed_before(p_contact uuid) returns boolean
language sql stable set search_path='' as $$
  with tree as materialized (select weft.consent_merge_tree(weft.conversation_contact(p_contact)) id)
  select exists(select from weft.contacts c join weft.mail_oppositions o on o.company_id=c.company_id and o.address=any(c.former_mail)
    where c.company_id=weft.require_company() and c.id in(select id from tree)
      and not exists(select from weft.contact_channels a where a.company_id=c.company_id and a.kind='email'
        and a.contact_id in(select id from tree) and weft.mail_suppression_key(a.company_id,a.value)=o.address))
$$;
-- One of the missing numbers may have refused SMS. Only the number itself tells it, so nobody can
-- say until the contact has it again.
create function weft.sms_unsure(p_contact uuid) returns boolean
language sql stable set search_path='' as $$
  with tree as materialized (select weft.consent_merge_tree(p_contact) id)
  select exists(select from weft.contacts c cross join unnest(c.missing_phones) k
    where c.company_id=weft.require_company() and c.id in(select id from tree)
      and not exists(select from weft.web_reminder_numbers n where n.company_id=c.company_id
        and n.contact_id in(select id from tree) and weft.wa_key(n.company_id,'p:'||weft.phone_digits(n.phone))=k))
$$;
-- The server alone computes the key of a number for the SMS opt-outs (0116), so it asks for the
-- numbers the contact had, and then whether one of their keys refused. Null: nobody can say.
create function weft.sms_former_phones(p_contact uuid,p_site uuid) returns text[]
language sql security definer set search_path='' as $$
  select case when weft.sms_recipient(p_contact,p_site,weft.require_web_credential()) is null or not weft.sms_unsure(p_contact)
    then array(select distinct weft.phone_digits(n.phone) from weft.web_reminder_numbers n
    where weft.sms_recipient(p_contact,p_site,weft.require_web_credential()) is not null
      and n.company_id=weft.require_company() and n.contact_id in(select weft.consent_merge_tree(p_contact))
      and weft.contact_phone_left(p_contact,n.phone)) end
$$;
create function weft.sms_opposed(p_keys bytea[]) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select from weft.sms_oppositions where company_id=weft.require_company() and phone_key=any(p_keys))
$$;

-- Reading a conversation by email does not need the address any more: the answer to it does.
create function weft.mail_reader_ok(person uuid,site uuid,contact uuid) returns boolean
language sql stable set search_path='' as $$
 select exists(select from weft.contacts c where c.company_id=weft.require_company() and c.id=contact and c.merged_into is null
 and c.assignee=person and c.site_id=site and array['notes','email'] <@ weft.visible_fields(person,'contact',contact,array[site],person)
 and weft.grant_covers(person,'contact','update',array['notes'],contact,array[site],person))
$$;
create or replace function weft.mail_contact_ok(person uuid,site uuid,contact uuid,peer text) returns boolean
language sql stable set search_path='' as $$
 select weft.mail_reader_ok(person,site,contact) and exists(select from weft.contact_channels a
 where a.company_id=weft.require_company() and a.contact_id=contact and a.kind='email' and a.value=peer)
$$;

-- Whether a conversation of a mailbox is with an address the contact has now.
create function weft.mail_peer_now(t weft.conversation_threads) returns boolean
language sql stable set search_path='' as $$
  select t.contact_id is null or not exists(select from weft.mailboxes b where b.company_id=t.company_id and b.channel_id=t.channel_id)
    or exists(select from weft.contact_channels a where a.company_id=t.company_id and a.contact_id=t.contact_id
      and a.kind='email' and a.value=t.peer_address)
$$;

do $$
declare c record; body text;
begin
  for c in select * from(values
    ('conversation_before_queue(uuid,weft.conversation_threads)',
      'weft.mail_contact_ok(viewer,b.site_id,thread_row.contact_id,thread_row.peer_address)',
      'weft.mail_reader_ok(viewer,b.site_id,thread_row.contact_id)'),
    ('mail_allowed(uuid,weft.conversation_threads)','weft.conversation_thread_visible(viewer,t) and',
      'weft.conversation_thread_visible(viewer,t) and weft.mail_peer_now(t) and not coalesce(weft.mail_opposed_before(t.contact_id),false) and'),
    -- An answer from an address that is not of the contact any more opens a conversation of nobody.
    ('mail_deliver(jsonb)','and t.state=''open''','and t.state=''open'' and weft.mail_peer_now(t)'),
    ('wa_allowed(uuid,weft.conversation_threads,boolean)','and not weft.wa_opposed(t.company_id,t.wa_peer)',
      'and not weft.wa_opposed(t.company_id,t.wa_peer) and (t.contact_id is null or not(
 weft.contact_phone_left(t.contact_id,t.peer_phone) or weft.wa_opposed_before(t.contact_id,t.wa_peer)))'),
    -- A sequence stops at its next step.
    ('conversation_matches_thread(uuid,uuid,uuid,text,text)','and weft.conversation_thread_visible(person,t)',
      'and weft.conversation_thread_visible(person,t) and not weft.contact_phone_left(contact,t.peer_phone) and weft.mail_peer_now(t)'),
    -- What the queue and the first message to a contact (0157, 0158) say of a refusal from before.
    ('conversation_opposed(weft.conversation_threads)','weft.wa_opposed(t.company_id,t.wa_peer) or',
      'weft.wa_opposed(t.company_id,t.wa_peer) or t.contact_id is not null and (t.wa_peer is not null
 and weft.wa_opposed_before(t.contact_id,t.wa_peer) or t.peer_address is not null and weft.mail_opposed_before(t.contact_id)) or'),
    ('conversation_start_check(uuid,weft.contacts,weft.conversation_queues)','weft.wa_opposed(c.company_id,t.wa_peer)',
      'weft.wa_opposed(c.company_id,t.wa_peer) or weft.wa_opposed_before(c.id,t.wa_peer)'),
    -- The open conversation of an old number does not hide the way to write to the new one.
    ('conversation_start_for(uuid)','and weft.conversation_thread_visible(viewer,t) order by',
      'and weft.conversation_thread_visible(viewer,t)
        and (s.phone is null or not coalesce(weft.contact_phone_left(c.id,t.peer_phone),false)) order by'),
    ('conversation_thread_state(uuid,text)','''mayAnswer'',weft.conversation_may_answer(viewer,t),',
      '''mayAnswer'',weft.conversation_may_answer(viewer,t),''left'',t.contact_id is not null
      and (coalesce(weft.contact_phone_left(t.contact_id,t.peer_phone),false) or not weft.mail_peer_now(t)),'),
    ('erase_subject_before_purpose(uuid)','set erased_at=clock_timestamp(),','set former_mail=''{}'',missing_phones=''{}'',erased_at=clock_timestamp(),')
  ) x(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'unexpected definition of %: %',c.fn,c.was;
    end if;
    execute replace(body,c.was,c.now);
  end loop;
end $$;

-- A link that went to the old number or address may be in the hands of somebody else: the link of
-- a personal document and a consent request sent by link or message close. This holds for every way
-- to change a number: this save, its undo, an assistant (0020) and an import, which removes each
-- value and writes it again. So it looks at the end of the transaction.
create function weft.contact_channel_left() returns trigger
language plpgsql security definer set search_path='' as $$
declare tree uuid[];
begin
  if weft.current_company_id() is distinct from old.company_id then return null; end if;
  tree:=array(select weft.consent_merge_tree(old.contact_id));
  if exists(select from weft.contact_channels a where a.company_id=old.company_id and a.kind=old.kind and a.contact_id=any(tree)
    and case old.kind when 'phone' then weft.phone_digits(a.value)=weft.phone_digits(old.value) else a.value=old.value end) then
    return null;
  end if;
  if old.kind='email' then
    update weft.contacts set former_mail=former_mail||weft.mail_suppression_key(old.company_id,old.value)
      where company_id=old.company_id and id=old.contact_id and erased_at is null
        and weft.mail_suppression_key(old.company_id,old.value)<>all(former_mail);
  end if;
  delete from weft.consent_requests where company_id=old.company_id and channel in('link','message')
    and (subject=any(tree) or responder=any(tree));
  delete from weft.personal_document_links l using weft.personal_documents d
    where l.company_id=old.company_id and d.company_id=l.company_id and d.id=l.document and d.contact=any(tree);
  return null;
end $$;
create constraint trigger contact_channel_left after update of value or delete on weft.contact_channels
  deferrable initially deferred for each row execute function weft.contact_channel_left();

revoke all on function weft.contact_details_open(uuid,weft.contacts),weft.audit_admitted_person(text,text,text,integer,text,uuid),
  weft.contact_kind_open(weft.contacts),weft.contact_details_for(uuid),weft.contact_detail_now(weft.contacts,text,uuid),
  weft.contact_change_details(uuid,uuid,jsonb),weft.history_inverse(uuid,weft.audit_facts),
  weft.record_history_for(text,uuid,uuid),weft.phone_digits(text),weft.contact_phone_left(uuid,text),weft.wa_opposed_before(uuid,text),
  weft.mail_opposed_before(uuid),weft.sms_unsure(uuid),weft.sms_former_phones(uuid,uuid),weft.sms_opposed(bytea[]),
  weft.mail_reader_ok(uuid,uuid,uuid),weft.mail_peer_now(weft.conversation_threads),weft.contact_channel_left() from public;
grant execute on function weft.contact_details_for(uuid),weft.contact_change_details(uuid,uuid,jsonb),
  weft.sms_former_phones(uuid,uuid),weft.sms_opposed(bytea[]) to weft_business;
grant execute on function weft.record_history_for(text,uuid,uuid) to weft_business,weft_assistant;
