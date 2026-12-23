-- SPDX-License-Identifier: AGPL-3.0-only
-- Old originals stay readable only while the declaration is open, or after a
-- yes on the card that asked about those old data, and only until the next no
-- or withdrawal. ended_by cannot record that yes: reconcile writes ended_by
-- yes for any valid proof. declared_yes_at stores the moment of that yes,
-- bound to the receipt, respondent and role of that answer. Majority is read
-- from that receipt. The yes counts only while that respondent is still
-- entitled. A renewal yes covers new data only. Rows already closed with
-- ended_by yes keep declared_yes_at null, so those originals stay closed.
-- No production database has applied this migration.
-- A cautious merge or unmerge closes every open declaration in the tree with
-- ended_by merged. The person did not answer that card, so the value is not no.
-- That close never reopens, including after the contacts are separated.

alter table weft.consent_declarations drop constraint consent_declarations_ended_by_check;
alter table weft.consent_declarations add constraint consent_declarations_ended_by_check
  check (ended_by in ('yes','no','revoked','merged'));

alter table weft.consent_declarations add column declared_yes_at timestamptz;
alter table weft.consent_declarations add column declared_yes_receipt uuid;
alter table weft.consent_declarations add column declared_yes_respondent uuid;
alter table weft.consent_declarations add column declared_yes_role text;
alter table weft.consent_declarations add column declared_yes_variant text;
alter table weft.consent_declarations add constraint consent_declarations_declared_yes
  check (
    (declared_yes_at is null and declared_yes_receipt is null and declared_yes_respondent is null
      and declared_yes_role is null and declared_yes_variant is null)
    or (declared_yes_at is not null and declared_yes_receipt is not null and declared_yes_respondent is not null
      and declared_yes_role in ('self','parent','soleParent','guardian')
      and declared_yes_variant = 'declared')
  );

alter table weft.consent_requests add column shown_variant text;

-- The variant is chosen on the server from the role, the status at issue, and
-- the installed card. The client never supplies it.
create function weft.consent_shown_variant(p_role text, p_previous text, q jsonb)
returns text language sql immutable set search_path='' as $$
  select case
    when p_previous='declared' and (
      (p_role='self' and q ? 'declared')
      or (p_role='parent' and q ? 'declaredParent')
      or (p_role='soleParent' and q ? 'declaredSoleParent')
      or (p_role='guardian' and q ? 'declaredGuardian')
    ) then 'declared'
    when p_role='self' and p_previous='renew' and q ? 'renew' then 'renew'
    else p_role
  end
$$;
revoke all on function weft.consent_shown_variant(text,text,jsonb) from public;

-- The declared yes belongs to the respondent who gave it, and only to the
-- receipt of that answer. A missing receipt keeps the old data closed. A
-- parent, sole parent or guardian stops counting when that receipt reaches
-- majority, and when that family link is gone. A sole-parent yes also stops
-- when the child has more than one family link. Self stays the respondent.
create function weft.declared_yes_current(p_subject uuid, p_plugin uuid, p_purpose text)
returns boolean language sql stable set search_path='' as $$
  select exists (
    select from weft.consent_declarations d
    join weft.consent_receipts rec on rec.company_id=d.company_id
      and rec.id=d.declared_yes_receipt and rec.subject=p_subject
      and rec.responder=d.declared_yes_respondent
    where d.company_id=weft.require_company()
      and d.subject=p_subject and d.plugin=p_plugin and d.purpose=p_purpose
      and d.declared_yes_at is not null
      and d.declared_yes_respondent is not null
      and (
        (d.declared_yes_role='self' and d.declared_yes_respondent=p_subject)
        or (
          d.declared_yes_role in ('parent','soleParent','guardian')
          and rec.majority > weft.tax_company_date(statement_timestamp())
          and exists (
            select from weft.contact_relations rel
            join weft.contacts a on a.company_id=rel.company_id and a.id=d.declared_yes_respondent
            where rel.company_id=d.company_id and rel.type='family'
              and rel.first_id=least(p_subject, d.declared_yes_respondent)
              and rel.second_id=greatest(p_subject, d.declared_yes_respondent)
              and a.merged_into is null and a.erased_at is null
          )
          and (
            d.declared_yes_role <> 'soleParent'
            or (
              select count(*) from weft.contact_relations fam
              where fam.company_id=d.company_id and fam.type='family'
                and p_subject in (fam.first_id, fam.second_id)
            ) = 1
          )
        )
      )
  )
$$;
revoke all on function weft.declared_yes_current(uuid,uuid,text) from public;

-- Offer the declared card while the declaration is open, and again when a
-- stored declared yes is no longer current. A renew card stays for new data.
create function weft.consent_ask_variant(p_subject uuid, p_plugin uuid, p_purpose text,
  p_role text, p_previous text, q jsonb) returns text
language sql stable set search_path='' as $$
  select case
    when (
      (p_role='self' and q ? 'declared')
      or (p_role='parent' and q ? 'declaredParent')
      or (p_role='soleParent' and q ? 'declaredSoleParent')
      or (p_role='guardian' and q ? 'declaredGuardian')
    ) and (
      p_previous='declared'
      or exists (
        select from weft.consent_declarations d
        where d.company_id=weft.require_company()
          and d.subject=p_subject and d.plugin=p_plugin and d.purpose=p_purpose
          and d.declared_yes_at is not null
          and not weft.declared_yes_current(p_subject, p_plugin, p_purpose)
      )
    ) then 'declared'
    else weft.consent_shown_variant(p_role, p_previous, q)
  end
$$;
revoke all on function weft.consent_ask_variant(uuid,uuid,text,text,text,jsonb) from public;

update weft.consent_requests r set shown_variant=coalesce(
  weft.consent_shown_variant(
    r.role,
    r.previous,
    (select p.manifest->'data'->'consentRequests'->r.purpose
      from weft.plugins p where p.company_id=r.company_id and p.id=r.plugin)
  ),
  r.role
);
alter table weft.consent_requests alter column shown_variant set not null;
alter table weft.consent_requests add constraint consent_requests_shown_variant
  check (shown_variant in ('self','parent','soleParent','guardian','renew','declared'));

-- Parent and guardian declared copies are optional. Check them with the same
-- erasure and given-name rules as the ordinary role copies.
create or replace function weft.consent_copy_issue(card jsonb) returns text
language plpgsql immutable set search_path='' as $$
declare variant text; field text; content text;
begin
  if card ? 'eraseOnDecline' and card->'eraseOnDecline' is distinct from 'false'::jsonb then
    return 'Automatic erasure on refusal is not available';
  end if;
  foreach variant in array array['self','declared','declaredParent','declaredSoleParent','declaredGuardian','renew','parent','soleParent','guardian'] loop
    for field,content in select key,value from jsonb_each_text(card->variant) loop
      if (field in ('decline','no') and content ~* 'cancellazion') or content ~* '(cancelliamo|cancelleremo|eliminiamo|elimineremo|rimuoviamo|rimuoveremo|verranno cancellat|saranno cancellat|vengono cancellat|we[''’]ll (delet|eras|remov)|data (is|are) (delet|eras|remov)|will (be )?(delet|eras|remov)|we (delet|eras|remov))' then
        return 'Automatic erasure on refusal is not available';
      end if;
      if content ~ '[{}]' and (variant not in ('parent','soleParent','guardian','declaredParent','declaredSoleParent','declaredGuardian') or field<>'question'
          or content !~ '^[^{}]*[{]givenName[}][^{}]*$') then
        return 'Use {givenName} once in a parent or guardian question only';
      end if;
    end loop;
  end loop;
  return null;
end $$;

create or replace function weft.consent_issue(p_subject uuid,p_plugin uuid,p_purpose text,p_channel text,p_role text,
  p_responder uuid,p_birth date,p_hash bytea,p_review boolean) returns uuid
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  p weft.plugins; c weft.contacts; revision uuid; majority date; previous text;
  ticket uuid:=gen_random_uuid(); given text; variant text;
  today date:=weft.tax_company_date(statement_timestamp());
begin
  perform weft.lock_team(weft.require_company());
  perform weft.expire_consent();
  select * into p from weft.plugins where company_id=tenant and id=p_plugin and state='enabled'
    and (manifest#>'{data,consentRequests}') ? p_purpose for share;
  if not found then return null; end if;
  select * into c from weft.contacts a where company_id=tenant and id=p_subject and kind='person'
    and merged_into is null and erased_at is null and weft.company_contact_allowed(viewer,a,true,true) for update;
  if not found then return null; end if;
  if p_channel='cancel' then
    delete from weft.consent_requests where company_id=tenant and plugin=p_plugin and subject=p_subject and purpose=p_purpose;
    return case when found then ticket end;
  end if;
  if weft.consent_pending(p_subject) or weft.consent_pending(p_responder) then return null; end if;
  previous:=weft.consent_status(p_subject,p,p_purpose);
  if p_role not in ('self','parent','soleParent','guardian') or p_review is distinct from (previous in ('yes','no','revoked')) or
    (p.manifest->'data'->'consentRequests'->p_purpose ? p_role) is not true then return null; end if;
  if p_role='self' then
    if p_responder is distinct from p_subject or p_birth is not null or exists(
      select from weft.consent_receipts m where m.company_id=tenant and m.subject=p_subject and m.majority>today)
      then return null; end if;
  else
    majority:=(p_birth+interval '18 years')::date;
    if p_birth is null or p_birth>today or majority<=today or (p_role='guardian' and not weft.consent_manager(viewer))
      then return null; end if;
    select r.revision into revision from weft.contact_relations r
      join weft.contacts a on a.company_id=r.company_id and a.id=p_responder
      where r.company_id=tenant and r.first_id=least(p_subject,p_responder) and r.second_id=greatest(p_subject,p_responder)
        and r.type='family' and a.merged_into is null and a.erased_at is null and weft.company_contact_allowed(viewer,a,true,false) for share;
    if not found then return null; end if;
  end if;
  if weft.consent_copy_issue(p.manifest->'data'->'consentRequests'->p_purpose) is not null then return null; end if;
  variant:=weft.consent_ask_variant(p_subject,p.id,p_purpose,p_role,previous,p.manifest->'data'->'consentRequests'->p_purpose);
  if p_channel='message' and strpos(p.manifest->'data'->'consentRequests'->p_purpose->(
      case variant when 'declared' then case p_role
        when 'self' then 'declared' when 'parent' then 'declaredParent'
        when 'soleParent' then 'declaredSoleParent' when 'guardian' then 'declaredGuardian' end
      when 'renew' then 'renew' else p_role end)->>'question','{givenName}')>0
    then return null; end if;
  if p_channel<>'message' and (p_role in ('parent','soleParent') or (p_role='guardian' and
    strpos(p.manifest->'data'->'consentRequests'->p_purpose->(
      case variant when 'declared' then 'declaredGuardian' else p_role end)->>'question','{givenName}')>0)) then
    given:=weft.consent_given_name(viewer,c);
    if given is null then return null; end if;
  end if;
  delete from weft.consent_requests where company_id=tenant and plugin=p_plugin and subject=p_subject and purpose=p_purpose;
  insert into weft.consent_requests(id,company_id,plugin,purpose,subject,token_hash,operator,site,responder,
    role,relation_revision,majority,channel,card_hash,previous,shown_variant,expires_at)
  values(ticket,tenant,p.id,p_purpose,c.id,case when p_channel='message' then sha256(convert_to(ticket::text,'UTF8')) else p_hash end,viewer,c.site_id,p_responder,p_role,revision,majority,p_channel,
    sha256(convert_to(p.manifest::text||coalesce(given,''),'UTF8')),previous,variant,
    clock_timestamp()+case when p_channel='tablet' then interval '10 minutes' else interval '24 hours' end);
  return ticket;
end $$;

create or replace function weft.consent_answer(p_hash bytea,p_answer boolean,p_message text,p_next bytea) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); r weft.consent_requests; p weft.plugins;
  e jsonb; f jsonb; q jsonb; copy jsonb; instant timestamptz; given text;
  proof_id uuid:=gen_random_uuid(); state_id uuid:=gen_random_uuid(); file bytea; state_value jsonb;
begin
  perform weft.lock_team(weft.require_company());
  perform weft.expire_consent();
  select * into r from weft.consent_requests where company_id=tenant and token_hash=p_hash;
  if not found then return null; end if;
  select * into p from weft.plugins where company_id=tenant and id=r.plugin and state='enabled' for share;
  if not found then return null; end if;
  q:=p.manifest->'data'->'consentRequests'->r.purpose;
  if weft.consent_copy_issue(q) is not null then return null; end if;
  select case when r.channel<>'message' and (r.role in ('parent','soleParent')
    or (r.role='guardian' and strpos(q->(case r.shown_variant when 'declared' then 'declaredGuardian' else r.role end)->>'question','{givenName}')>0))
    then weft.consent_given_name(r.operator,c) end into given
    from weft.contacts c join weft_auth.users u on u.id=r.operator and u.deactivated_at is null
    where c.company_id=tenant and c.id=r.subject and c.site_id=r.site and c.merged_into is null and c.erased_at is null
      and weft.company_contact_allowed(r.operator,c,true,true) for update of c;
  -- A changed name or lost field access must never change the text under a live ticket.
  if not found or sha256(convert_to(p.manifest::text||coalesce(given,''),'UTF8'))<>r.card_hash then
    return null;
  end if;
  if r.role='guardian' and not weft.consent_manager(r.operator)
    then return null; end if;
  if r.role<>'self' then
    perform from weft.contact_relations l join weft.contacts a on a.company_id=l.company_id and a.id=r.responder
      where l.company_id=tenant and l.revision=r.relation_revision and l.type='family'
        and l.first_id=least(r.subject,r.responder) and l.second_id=greatest(r.subject,r.responder)
        and a.merged_into is null and a.erased_at is null and weft.company_contact_allowed(r.operator,a,true,false) for share;
    if not found then return null; end if;
  end if;
  perform from weft.consent_requests where company_id=tenant and id=r.id and token_hash=p_hash for update;
  instant:=clock_timestamp();
  if not found or weft.consent_pending(r.subject) or weft.consent_pending(r.responder) or r.expires_at<=instant or r.majority<=weft.tax_company_date(instant)
    or (r.role='self' and exists(select from weft.consent_receipts m where m.company_id=tenant
      and m.subject=r.subject and m.majority>weft.tax_company_date(instant)))
    or r.previous<>weft.consent_status(r.subject,p,r.purpose)
    or (r.channel='message')<>(p_message is not null)
    or (p_message is not null and p_message !~ '^[A-Za-z0-9._:-]{1,200}$') then return null; end if;
  if r.shown_variant is distinct from weft.consent_ask_variant(r.subject,r.plugin,r.purpose,r.role,r.previous,q) then
    return null;
  end if;
  copy:=case r.shown_variant
    when 'declared' then case r.role
      when 'self' then q->'declared'
      when 'parent' then q->'declaredParent'
      when 'soleParent' then q->'declaredSoleParent'
      when 'guardian' then q->'declaredGuardian'
    end
    when 'renew' then q->'renew'
    else q->r.role
  end;
  if copy is null then return null; end if;
  if strpos(copy->>'question','{givenName}')>0 then
    if given is null then return null; end if;
    copy:=jsonb_set(copy,'{question}',to_jsonb(replace(copy->>'question','{givenName}',given)));
  elsif given is not null then
    copy:=jsonb_set(copy,'{question}',to_jsonb(given||' · '||(copy->>'question')));
  end if;
  if p_answer is null then
    return jsonb_build_object('text',copy,'version',q->'version','theme',weft.company_theme_values(tenant),'illustration',q->'illustration',
      'previous',case when r.previous='yes' then 'yes' when r.previous in ('no','revoked') then 'no' end);
  end if;
  e:=p.manifest#>'{data,consentEvidence}'; f:=e->'fields';
  delete from weft.consent_requests where company_id=tenant and id=r.id;
  if not p_answer then
    -- A no ends an open declaration. A later no clears the declared yes and
    -- leaves an earlier ended_by unchanged.
    update weft.consent_declarations set
      declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
      declared_yes_role=null, declared_yes_variant=null,
      ended_at=coalesce(ended_at,instant),
      ended_by=coalesce(ended_by,'no')
      where company_id=tenant and subject=r.subject and plugin=p.id and purpose=r.purpose
        and (ended_at is null or declared_yes_at is not null);
    -- A no on a contact that has absorbed others closes the other open
    -- declarations of that purpose. Those people did not answer this card.
    update weft.consent_declarations set
      declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
      declared_yes_role=null, declared_yes_variant=null,
      ended_at=instant, ended_by='merged'
      where company_id=tenant and plugin=p.id and purpose=r.purpose
        and ended_at is null and subject<>r.subject
        and subject in (select weft.consent_merge_tree(r.subject));
    -- Terminal for every existing binding, including manually recorded proof.
    update weft.plugin_company_records s set version=s.version+1,
      value=s.value||jsonb_build_object(f->>'revoked',true)||
        case when f ? 'revokedAt' then jsonb_build_object(f->>'revokedAt',instant) else '{}'::jsonb end
      where s.company_id=tenant and s.plugin=p.id and s.resource=e->>'state'
        and s.value->>(f->>'purpose')=r.purpose and s.value->(f->>'revoked')='false'
        and exists(select from weft.record_subjects l where l.company_id=tenant and l.kind='plugin'
          and l.record_id=s.id and l.subject_id=r.subject and l.ended_at is null);
    if found then
      perform weft.write_action_fact(gen_random_uuid(),'succeeded','system','policy','cli',
        'core.consent.revoked',1,'contact',r.subject,null);
    end if;
    insert into weft.consent_refusals(company_id,subject,plugin,purpose,version,decided_at)
      values(tenant,r.subject,p.id,r.purpose,q->>'version',instant)
      on conflict(company_id,plugin,purpose,subject) do update set version=excluded.version,decided_at=excluded.decided_at;
    update weft.consent_refusals set had_proof=weft.consent_status(r.subject,p,r.purpose)='revoked'
      where company_id=tenant and subject=r.subject and plugin=p.id and purpose=r.purpose and had_proof is null;
    return jsonb_build_object('choiceDate',weft.tax_company_date(instant),'confirmation',copy->'no','tablet',r.channel='tablet');
  end if;
  -- The link trigger reconciles positive evidence from every entry point.
  -- A yes on the declared card always writes this ticket's own receipt, even
  -- when the live status is already yes. An ordinary review yes writes none.
  if r.previous<>'yes' or r.shown_variant='declared' then
    file:=convert_to(jsonb_build_object('subject',r.subject,'responder',r.responder,'role',r.role,
      'purpose',r.purpose,'text',copy,'version',q->'version','answer','yes','at',instant,
      'operator',r.operator,'site',r.site,'channel',r.channel,'session',r.id,'message',p_message,
      'majority',r.majority)::text,'UTF8');
    state_value:=jsonb_build_object(f->>'purpose',r.purpose,f->>'proofRef',proof_id::text,f->>'revoked',false)
      || case when f ? 'revokedAt' then jsonb_build_object(f->>'revokedAt',null) else '{}'::jsonb end;
    insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value) values
      (tenant,proof_id,p.id,e->>'proof',proof_id::text,r.purpose,
        jsonb_build_object('format','application/json','sha256',encode(sha256(file),'hex'),'receipt',r.id)),
      (tenant,state_id,p.id,e->>'state',state_id::text,r.purpose,state_value);
    insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
      values(tenant,'plugin',proof_id,r.subject,'consent',r.purpose,true),
            (tenant,'plugin',state_id,r.subject,'consent',r.purpose,true);
    insert into weft.consent_receipts(company_id,id,subject,responder,proof,state,majority,body,digest)
      values(tenant,r.id,r.subject,r.responder,proof_id,state_id,r.majority,file,sha256(file));
  end if;
  -- Only a yes on the ticket that showed the declared card records that moment,
  -- bound only to this ticket's receipt. If that receipt is missing, the old
  -- data stay closed. A stale yes may be replaced only by a new declared yes
  -- from the respondent entitled now.
  if r.shown_variant='declared' and exists(
    select from weft.consent_receipts
    where company_id=tenant and id=r.id and subject=r.subject and responder=r.responder
  ) then
    update weft.consent_declarations set
      declared_yes_at=instant,
      declared_yes_receipt=r.id,
      declared_yes_respondent=r.responder,
      declared_yes_role=r.role, declared_yes_variant='declared'
      where company_id=tenant and subject=r.subject and plugin=p.id and purpose=r.purpose
        and (declared_yes_at is null
          or not weft.declared_yes_current(r.subject,p.id,r.purpose));
  end if;
  -- Short-lived, separate review capability. Never refresh the original deadline.
  -- The review card follows the same ask rule, because previous is now yes.
  if p_next is not null and r.channel in ('link','qr') then
    r.token_hash:=p_next; r.previous:='yes';
    r.shown_variant:=weft.consent_ask_variant(r.subject,p.id,r.purpose,r.role,'yes',q);
    r.id:=gen_random_uuid();
    insert into weft.consent_requests select r.*;
  end if;
  return jsonb_build_object('choiceDate',weft.tax_company_date(instant),'confirmation',copy->'yes','tablet',r.channel='tablet',
    'reviewable',r.channel in ('link','qr'));
end $$;

create or replace function weft.consent_reconcile() returns trigger language plpgsql set search_path='' as $$
declare item uuid; hit record;
begin
  if tg_table_name='record_subjects' then item:=new.record_id; else item:=new.id; end if;
  for hit in
    select s.company_id,s.plugin,l.subject_id,s.value->>(f->>'purpose') as purpose,
      (s.value->(f->>'revoked')='true' or (f ? 'revokedAt' and s.value->(f->>'revokedAt')<>'null')) as revoked,
      weft.valid_evidence(l.subject_id,s.value->>(f->>'purpose'),jsonb_build_object('state',s.id,
        'version',s.version,'proof',d.id,'proofVersion',d.version)) as valid
    from weft.plugin_company_records changed
    join weft.plugins p on p.company_id=changed.company_id and p.id=changed.plugin
    cross join lateral (select p.manifest#>'{data,consentEvidence}' as e) spec
    cross join lateral (select e->'fields' as f) mapping
    join weft.plugin_company_records s on s.company_id=p.company_id and s.plugin=p.id and s.resource=e->>'state'
    join weft.record_subjects l on l.company_id=s.company_id and l.record_id=s.id and l.kind='plugin' and l.ended_at is null
    left join weft.plugin_company_records d on d.company_id=s.company_id and d.plugin=p.id
      and d.resource=e->>'proof' and d.record_key=s.value->>(f->>'proofRef')
    where changed.id=item and changed.company_id=new.company_id and item in (s.id,d.id)
      and (p.manifest#>'{data,consentRequests}') ? (s.value->>(f->>'purpose'))
  loop
    if hit.valid then
      -- Any valid proof, including a manual proof, closes an open declaration.
      -- It never records a yes on the declared card.
      update weft.consent_declarations set ended_at=clock_timestamp(),ended_by='yes'
        where company_id=hit.company_id and subject=hit.subject_id and plugin=hit.plugin
          and purpose=hit.purpose and ended_at is null;
      delete from weft.consent_refusals where company_id=hit.company_id and subject=hit.subject_id
        and plugin=hit.plugin and purpose=hit.purpose;
    elsif hit.revoked then
      update weft.consent_declarations set
        declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
        declared_yes_role=null, declared_yes_variant=null,
        ended_at=coalesce(ended_at,clock_timestamp()),
        ended_by=case when ended_at is null then 'revoked' else ended_by end
        where company_id=hit.company_id and subject=hit.subject_id and plugin=hit.plugin
          and purpose=hit.purpose and (ended_at is null or declared_yes_at is not null);
      -- A withdrawal while contacts are merged closes the other open declarations.
      update weft.consent_declarations set
        declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
        declared_yes_role=null, declared_yes_variant=null,
        ended_at=clock_timestamp(), ended_by='merged'
        where company_id=hit.company_id and plugin=hit.plugin and purpose=hit.purpose
          and ended_at is null and subject<>hit.subject_id
          and subject in (select weft.consent_merge_tree(hit.subject_id));
    end if;
  end loop;
  return new;
end $$;

create or replace function weft.history_status(subject uuid,installation uuid,purpose text)
returns text language sql stable set search_path='' as $$
  select case
    when s.live is null then null
    when s.live in ('yes','declared') and exists(
      select from weft.consent_declarations d
      where d.company_id=weft.require_company()
        and d.subject=$1 and d.plugin=$2 and d.purpose=$3
        and d.ended_at is not null
        and not weft.declared_yes_current($1,$2,$3)
    ) then 'no'
    else s.live
  end
  from (
    select weft.consent_status($1,p,$3) as live
    from weft.plugins p
    where p.company_id=weft.require_company() and p.id=$2 and p.state='enabled'
      and p.manifest->'data'->'consentRequests'->$3->'internalDeclaration'='true'
      and not weft.consent_pending($1)
  ) s
$$;

-- Display value for the current contact. declaredYesAt is the moment of the
-- yes on the declared card, or null. declarationOpen is true only while that
-- declaration is still open. Neither value is proof of consent.
create function weft.consent_history(p_token bytea,p_plugin text,p_subject uuid,p_purpose text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); ctx weft.plugin_contexts;
begin
  ctx:=weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_subject,clock_timestamp());
  if ctx.id is null or cardinality(ctx.plugin_chain)<>1 then return null; end if;
  return (select case
      when d.id is not null and d.ended_at is null
        then jsonb_build_object('declaredYesAt',null,'declarationOpen',true)
      when d.id is not null and d.declared_yes_at is not null
        and weft.declared_yes_current(c.id,p.id,p_purpose)
        and weft.history_status(c.id,p.id,p_purpose) in ('yes','declared')
        then jsonb_build_object('declaredYesAt',d.declared_yes_at,'declarationOpen',false)
      else jsonb_build_object('declaredYesAt',null,'declarationOpen',false)
    end
    from weft.plugins p join weft.contacts c on c.company_id=p.company_id
    left join weft.consent_declarations d on d.company_id=p.company_id and d.subject=c.id
      and d.plugin=p.id and d.purpose=p_purpose
    where p.company_id=weft.require_company() and p.plugin_id=p_plugin and p.state='enabled'
      and p.manifest->'data'->'consentRequests'->p_purpose->'internalDeclaration'='true'
      and not weft.consent_pending(c.id) and c.id=p_subject and c.merged_into is null
      and c.erased_at is null and weft.company_contact_allowed(viewer,c,true,false));
end $$;
revoke all on function weft.consent_history(bytea,text,uuid,text) from public;
grant execute on function weft.consent_history(bytea,text,uuid,text) to weft_business;

-- Person export must still find historical originals that the viewer hides.
-- Keep asset_visible strict for connectors, messages and third-party exports.
do $migration$
declare definition text;
  needle text := $old$and not weft.rights_shared(s.subject_id,s.kind,s.record_id) and weft.asset_visible(s.record_id)$old$;
  replacement text := $new$and not weft.rights_shared(s.subject_id,s.kind,s.record_id)
    and (weft.asset_visible(s.record_id) or exists(select from weft.private_assets h
      where h.company_id=tenant and h.id=s.record_id and h.history_plugin is not null
        and h.revoked_at is null and h.purpose='consent'))$new$;
begin
  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='person_request';
  if strpos(definition,needle)=0 then raise exception 'Missing rights guard in person_request'; end if;
  execute replace(definition,needle,replacement);
end $migration$;

-- Contacts of the surviving merge tree, at every depth. Climb merged_into to
-- the root first, so a withdrawal on an absorbed contact also sees the
-- survivor. The merge trigger runs before merged_into is set, and the unmerge
-- trigger runs after it is cleared, so the caller still names both contacts.
create function weft.consent_merge_tree(p_contact uuid) returns setof uuid
language sql stable security definer set search_path='' as $$
  with recursive up as (
    select c.id, c.merged_into
    from weft.contacts c
    where c.company_id=weft.require_company() and c.id=p_contact
    union
    select parent.id, parent.merged_into
    from weft.contacts parent
    join up child on parent.id=child.merged_into
    where parent.company_id=weft.require_company()
  ),
  root as (
    select coalesce(
      (select id from up where merged_into is null limit 1),
      p_contact
    ) as id
  ),
  tree as (
    select id from root
    union
    select c.id from weft.contacts c
    join tree t on c.merged_into=t.id
    where c.company_id=weft.require_company()
  )
  select id from tree
$$;
revoke all on function weft.consent_merge_tree(uuid) from public;

-- A no, refusal or withdrawal anywhere in the merge tree is cautious.
create function weft.consent_contact_cautious(p_contact uuid) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare p weft.plugins; purpose text; member uuid;
begin
  for member in select weft.consent_merge_tree(p_contact) loop
    if exists(select from weft.consent_refusals
        where company_id=weft.require_company() and subject=member) then
      return true;
    end if;
    if exists(select from weft.consent_declarations
        where company_id=weft.require_company() and subject=member
          and ended_by in ('no','revoked','merged')) then
      return true;
    end if;
    for p in select * from weft.plugins
        where company_id=weft.require_company() loop
      for purpose in
        select jsonb_object_keys(coalesce(p.manifest->'data'->'consentRequests','{}'::jsonb))
        union
        select d.purpose from weft.consent_declarations d
          where d.company_id=weft.require_company() and d.subject=member and d.plugin=p.id
        union
        select r.purpose from weft.consent_refusals r
          where r.company_id=weft.require_company() and r.subject=member and r.plugin=p.id
        union
        select s.value->>(p.manifest#>>'{data,consentEvidence,fields,purpose}')
        from weft.plugin_company_records s
        join weft.record_subjects l on l.company_id=s.company_id and l.record_id=s.id
          and l.kind='plugin' and l.subject_id=member
        where s.company_id=weft.require_company() and s.plugin=p.id
          and s.resource=p.manifest#>>'{data,consentEvidence,state}'
          and s.value->>(p.manifest#>>'{data,consentEvidence,fields,purpose}') is not null
      loop
        if weft.consent_status(member,p,purpose) in ('no','revoked') then
          return true;
        end if;
      end loop;
    end loop;
  end loop;
  return false;
end $$;
revoke all on function weft.consent_contact_cautious(uuid) from public;

-- Contacts linked to this contact by merges that were active at p_at.
-- Current merged_into is not enough: unmerge clears it before the trigger.
create function weft.consent_merge_tree_at(p_contact uuid, p_at timestamptz) returns setof uuid
language sql stable security definer set search_path='' as $$
  with recursive tree as (
    select p_contact as id
    union
    select case when m.survivor_id=t.id then m.absorbed_id else m.survivor_id end
    from tree t
    join weft.contact_merges m on m.company_id=weft.require_company()
      and (m.survivor_id=t.id or m.absorbed_id=t.id)
      and m.merged_at<=p_at
      and (m.undone_at is null or m.undone_at>p_at)
  )
  select id from tree
$$;
revoke all on function weft.consent_merge_tree_at(uuid,timestamptz) from public;

-- A no or withdrawal for this purpose on the contact itself.
create function weft.consent_purpose_cautious(p_subject uuid, p_plugin uuid, p_purpose text)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare p weft.plugins;
begin
  if exists(select from weft.consent_refusals
      where company_id=weft.require_company() and subject=p_subject
        and plugin=p_plugin and purpose=p_purpose) then
    return true;
  end if;
  if exists(select from weft.consent_declarations
      where company_id=weft.require_company() and subject=p_subject
        and plugin=p_plugin and purpose=p_purpose
        and ended_by in ('no','revoked','merged')) then
    return true;
  end if;
  select * into p from weft.plugins
    where company_id=weft.require_company() and id=p_plugin;
  if not found then return false; end if;
  return weft.consent_status(p_subject,p,p_purpose) in ('no','revoked');
end $$;
revoke all on function weft.consent_purpose_cautious(uuid,uuid,text) from public;

-- True when this contact's merge tree, now or in the past, held a no or
-- withdrawal for the purpose. A later declaration is refused in that case.
create function weft.consent_declare_blocked(p_subject uuid, p_plugin uuid, p_purpose text)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare moment timestamptz; member uuid; tenant uuid:=weft.require_company();
begin
  if exists(
    select from weft.consent_merge_tree(p_subject) id
    where weft.consent_purpose_cautious(id,p_plugin,p_purpose)
  ) then
    return true;
  end if;
  for moment in
    with recursive seen as (
      select p_subject as id
      union
      select case when m.survivor_id=s.id then m.absorbed_id else m.survivor_id end
      from seen s
      join weft.contact_merges m on m.company_id=tenant
        and (m.survivor_id=s.id or m.absorbed_id=s.id)
    )
    select distinct t.at from (
      select m.merged_at as at from weft.contact_merges m
        where m.company_id=tenant
          and m.survivor_id in (select id from seen)
          and m.absorbed_id in (select id from seen)
      union
      select r.decided_at from weft.consent_refusals r
        where r.company_id=tenant and r.plugin=p_plugin and r.purpose=p_purpose
          and r.subject in (select id from seen)
      union
      select d.ended_at from weft.consent_declarations d
        where d.company_id=tenant and d.plugin=p_plugin and d.purpose=p_purpose
          and d.ended_by in ('no','revoked','merged') and d.ended_at is not null
          and d.subject in (select id from seen)
    ) t
    where t.at is not null
  loop
    for member in select weft.consent_merge_tree_at(p_subject, moment) loop
      if exists(select from weft.consent_refusals
          where company_id=tenant and subject=member and plugin=p_plugin
            and purpose=p_purpose and decided_at<=moment)
        or exists(select from weft.consent_declarations
          where company_id=tenant and subject=member and plugin=p_plugin
            and purpose=p_purpose and ended_by in ('no','revoked','merged')
            and ended_at<=moment) then
        return true;
      end if;
    end loop;
  end loop;
  return false;
end $$;
revoke all on function weft.consent_declare_blocked(uuid,uuid,text) from public;

-- Close open declarations of a purpose when the combined tree holds a no or
-- withdrawal for that purpose. ended_by merged means the card was not answered.
-- The pairs come from the open declarations in the tree, so a disabled,
-- quarantined or retained plugin, and a purpose no longer in the manifest,
-- still close.
create function weft.consent_close_merged_declarations(p_company uuid, p_survivor uuid, p_absorbed uuid)
returns void language plpgsql security definer set search_path='' as $$
declare pair record; member uuid; cautious boolean;
begin
  for pair in
    select distinct d.plugin, d.purpose
    from weft.consent_declarations d
    where d.company_id=p_company and d.ended_at is null
      and d.subject in (
        select weft.consent_merge_tree(p_survivor)
        union
        select weft.consent_merge_tree(p_absorbed)
      )
  loop
    cautious:=false;
    for member in
      select weft.consent_merge_tree(p_survivor)
      union
      select weft.consent_merge_tree(p_absorbed)
    loop
      if weft.consent_purpose_cautious(member,pair.plugin,pair.purpose) then
        cautious:=true;
        exit;
      end if;
    end loop;
    if cautious then
      update weft.consent_declarations set
        declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
        declared_yes_role=null, declared_yes_variant=null,
        ended_at=clock_timestamp(), ended_by='merged'
      where company_id=p_company and plugin=pair.plugin and purpose=pair.purpose
        and ended_at is null
        and subject in (
          select weft.consent_merge_tree(p_survivor)
          union
          select weft.consent_merge_tree(p_absorbed)
        );
    end if;
  end loop;
end $$;
revoke all on function weft.consent_close_merged_declarations(uuid,uuid,uuid) from public;

create function weft.consent_merge_declared() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op='INSERT' or (tg_op='UPDATE' and new.undo_call is not null and old.undo_call is null) then
    if weft.consent_contact_cautious(new.survivor_id) or weft.consent_contact_cautious(new.absorbed_id) then
      update weft.consent_declarations set
        declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
        declared_yes_role=null, declared_yes_variant=null
      where company_id=new.company_id
        and subject in (
          select weft.consent_merge_tree(new.survivor_id)
          union
          select weft.consent_merge_tree(new.absorbed_id)
        )
        and declared_yes_at is not null;
    end if;
    perform weft.consent_close_merged_declarations(new.company_id, new.survivor_id, new.absorbed_id);
  end if;
  return new;
end $$;
revoke all on function weft.consent_merge_declared() from public;
create trigger consent_merge_declared
  after insert or update of undo_call on weft.contact_merges
  for each row execute function weft.consent_merge_declared();

-- An only parent who becomes two parents closes that sole-parent yes for
-- good. Removing the second family link does not reopen the old data.
create function weft.consent_sole_parent_split() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.type='family' then
    update weft.consent_declarations d set
      declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
      declared_yes_role=null, declared_yes_variant=null
    where d.company_id=new.company_id
      and d.subject in (new.first_id, new.second_id)
      and d.declared_yes_role='soleParent'
      and d.declared_yes_at is not null
      and (
        select count(*) from weft.contact_relations fam
        where fam.company_id=d.company_id and fam.type='family'
          and d.subject in (fam.first_id, fam.second_id)
      ) > 1;
  end if;
  return new;
end $$;
revoke all on function weft.consent_sole_parent_split() from public;
create trigger consent_sole_parent_split
  after insert on weft.contact_relations
  for each row execute function weft.consent_sole_parent_split();

-- Erasure drops the declared yes and its stored variant. Export includes both.
do $rights$
declare definition text; needle text; replacement text;
begin
  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='erase_subject';
  needle := $old$update weft.consent_declarations set reason='—',ended_at=coalesce(ended_at,clock_timestamp()),
        ended_by=coalesce(ended_by,'revoked') where company_id=tenant and subject=p_subject;$old$;
  replacement := $new$update weft.consent_declarations set reason='—',ended_at=coalesce(ended_at,clock_timestamp()),
        ended_by=coalesce(ended_by,'revoked'),
        declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
        declared_yes_role=null, declared_yes_variant=null
        where company_id=tenant and subject=p_subject;
      update weft.consent_requests set shown_variant=role
        where company_id=tenant and p_subject in (subject,responder);$new$;
  if strpos(definition,needle)=0 then raise exception 'Missing declaration erase in erase_subject'; end if;
  execute replace(definition,needle,replacement);

  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='consent_export';
  needle := $old$'declarations',array(select jsonb_build_object('purpose',purpose,'at',declared_at,'reason',reason,
        'endedAt',ended_at,'endedBy',ended_by)
      from weft.consent_declarations where company_id=weft.require_company() and subject=any(people))$old$;
  replacement := $new$'declarations',array(select jsonb_build_object('purpose',purpose,'at',declared_at,'reason',reason,
        'endedAt',ended_at,'endedBy',ended_by,'declaredYesAt',declared_yes_at,
        'declaredVariant',declared_yes_variant)
      from weft.consent_declarations where company_id=weft.require_company() and subject=any(people))$new$;
  if strpos(definition,needle)=0 then raise exception 'Missing declaration export in consent_export'; end if;
  execute replace(definition,needle,replacement);
end $rights$;

-- A declaration stays refused when this contact's merge tree, now or in the
-- past, contains a no or a withdrawal for that purpose. The team lock already
-- taken here serializes the check with a merge, an unmerge and an import.
create or replace function weft.consent_declare(p_subject uuid,p_plugin uuid,p_purpose text,p_reason text,
  p_session uuid,p_token bytea,p_batch text,p_subjects uuid[],p_digest text) returns text
language plpgsql security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); viewer uuid := weft.import_require_owner();
  p weft.plugins; fact uuid:=gen_random_uuid(); declaration uuid; ids uuid[]; digest bytea;
begin
  perform weft.lock_team(tenant);
  if p_session is null then return null; end if;
  if exists(select from weft.import_sessions where company_id=tenant and consent_subjects is not null
      and id<>p_session) then return null; end if;
  if p_batch is null then return null; end if;
  perform weft.import_require_open_session(p_session,p_token,'contacts',p_batch);
  select * into p from weft.plugins where company_id=tenant and id=p_plugin and state='enabled'
    and manifest->'data'->'consentRequests'->p_purpose->'internalDeclaration'='true' for share;
  if not found then return null; end if;
  perform from weft.contacts c where c.company_id=tenant and c.id=p_subject and c.kind='person'
    and c.merged_into is null and c.erased_at is null and weft.company_contact_allowed(viewer,c,false,true)
    and exists(select from weft.import_records i where i.company_id=tenant and i.target_kind='contact'
      and i.target_id=c.id and i.outcome in ('applied','updated','skipped')
      and i.session_id=p_session) for update;
  if not found or weft.consent_pending(p_subject) or weft.consent_status(p_subject,p,p_purpose)<>'none'
    or exists(select from weft.consent_declarations where company_id=tenant and subject=p_subject
      and plugin=p_plugin and purpose=p_purpose)
    or weft.consent_declare_blocked(p_subject,p_plugin,p_purpose) then return null; end if;
  if p_subjects is not null then
    select array_agg(distinct id order by id) into ids from unnest(p_subjects) as roster(id);
    digest:=sha256(convert_to(array_to_string(ids,','),'UTF8'));
    if ids is null or array_position(ids,null) is not null or not p_subject=any(ids)
      or p_digest is distinct from encode(digest,'hex')
      or exists(select unnest(ids) except select target_id from weft.import_records
        where company_id=tenant and session_id=p_session and target_kind='contact'
          and outcome in ('applied','updated','skipped')) then return null; end if;
    update weft.import_sessions set consent_subjects=ids,consent_digest=digest
      where company_id=tenant and id=p_session and consent_subjects is null;
  end if;
  select consent_digest into digest from weft.import_sessions where company_id=tenant and id=p_session
    and p_subject=any(consent_subjects) and (p_digest is null or encode(consent_digest,'hex')=p_digest)
    and (p_subjects is null or consent_subjects=ids);
  if digest is null then return null; end if;
  insert into weft.consent_declarations(company_id,subject,plugin,purpose,declared_by,reason)
    values(tenant,p_subject,p_plugin,p_purpose,viewer,p_reason) returning id into declaration;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.consent.declared',1,'contact',p_subject,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.consent.declared',1,'contact',p_subject,
    jsonb_build_object('declaration',declaration,'installation',p_plugin,'purpose',p_purpose,'reason',p_reason,'import',p_session));
  perform weft.close_attempt_row(fact);
  return encode(digest,'hex');
end $$;
revoke all on function weft.consent_declare(uuid,uuid,text,text,uuid,bytea,text,uuid[],text) from public;
grant execute on function weft.consent_declare(uuid,uuid,text,text,uuid,bytea,text,uuid[],text) to weft_business;
