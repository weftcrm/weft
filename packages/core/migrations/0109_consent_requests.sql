-- SPDX-License-Identifier: AGPL-3.0-only
-- A capability is never an actor credential. The only anonymous operation
-- looks up its digest and can return only published copy or a confirmation.
create table weft.consent_requests (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  plugin uuid not null, purpose text not null, subject uuid not null,
  token_hash bytea unique not null check(octet_length(token_hash)=32),
  operator uuid not null, site uuid not null, responder uuid not null,
  role text not null check(role in ('self','parent','soleParent','guardian')),
  relation_revision uuid, majority date,
  channel text not null check(channel in ('tablet','link','qr','message')),
  card_hash bytea not null, previous text not null, expires_at timestamptz not null,
  unique(company_id,id), unique(company_id,plugin,purpose,subject),
  foreign key(company_id,plugin) references weft.plugins(company_id,id) on delete cascade,
  foreign key(company_id,subject) references weft.contacts(company_id,id) on delete cascade,
  foreign key(company_id,responder) references weft.contacts(company_id,id) on delete cascade
);

create table weft.consent_refusals (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  plugin uuid not null, purpose text not null, subject uuid not null,
  decided_at timestamptz not null, version text not null,
  unique(company_id,id), unique(company_id,plugin,purpose,subject),
  foreign key(company_id,plugin) references weft.plugins(company_id,id) on delete cascade,
  foreign key(company_id,subject) references weft.contacts(company_id,id) on delete cascade
);

-- No proof, binding, subject link or externally consumable record.
create table weft.consent_declarations (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  plugin uuid not null, purpose text not null, subject uuid not null,
  declared_at timestamptz not null default clock_timestamp(), declared_by uuid not null,
  ended_at timestamptz, ended_by text check(ended_by in ('yes','no','revoked')),
  check((ended_at is null)=(ended_by is null)),
  reason text not null check(length(btrim(reason)) between 1 and 500 and reason !~ '[[:cntrl:]]'),
  unique(company_id,id), unique(company_id,plugin,purpose,subject),
  foreign key(company_id,subject) references weft.contacts(company_id,id) on delete cascade
);

-- The exact UTF-8 JSON file lives in the same commit as the evidence pair.
-- No service transport is enabled. A future adapter must recheck the choice.
create table weft.consent_receipts (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  subject uuid not null, responder uuid not null, proof uuid not null unique, state uuid not null unique,
  majority date, body bytea not null, digest bytea not null check(digest=sha256(body)),
  service_confirmation text not null default 'disabled' check(service_confirmation in ('disabled','cancelled')),
  unique(company_id,id),
  foreign key(company_id,subject) references weft.contacts(company_id,id) on delete cascade,
  foreign key(company_id,proof) references weft.plugin_company_records(company_id,id) on delete cascade,
  foreign key(company_id,state) references weft.plugin_company_records(company_id,id) on delete cascade
);

create table weft.consent_versions (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  plugin text not null, purpose text not null, version text not null, digest bytea not null,
  unique(company_id,id), unique(company_id,plugin,purpose,version)
);

do $$
declare t text;
begin
  foreach t in array array['consent_requests','consent_refusals','consent_receipts','consent_declarations','consent_versions'] loop
    execute format('alter table weft.%I enable row level security',t);
    execute format('alter table weft.%I force row level security',t);
    execute format('create policy tenant on weft.%I using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id())',t);
  end loop;
end $$;

create function weft.consent_pin() returns trigger language plpgsql set search_path='' as $$
declare r record;
begin
  for r in select * from jsonb_each(new.manifest#>'{data,consentRequests}') loop
    if ((new.manifest#>'{data,consentEvidence,purposes}') ? r.key
      and new.manifest->'data'->'companySchemas'->(new.manifest#>>'{data,consentEvidence,proof}')->'immutable'='true'
      and r.value ?& array['version','self','parent','soleParent']) is not true then
      raise exception 'invalid consent request';
    end if;
    insert into weft.consent_versions as v(company_id,plugin,purpose,version,digest)
      values(new.company_id,new.plugin_id,r.key,r.value->>'version',sha256(convert_to(r.value::text,'UTF8')))
      on conflict(company_id,plugin,purpose,version) do update set digest=excluded.digest where v.digest=excluded.digest;
    if not found then raise exception 'consent version reused'; end if;
  end loop;
  if tg_op='UPDATE' then
    delete from weft.consent_requests where company_id=new.company_id and plugin=new.id;
  end if;
  return new;
end $$;
revoke all on function weft.consent_pin() from public;
create trigger consent_pin after insert or update of manifest,state on weft.plugins
  for each row execute function weft.consent_pin();

create function weft.consent_invalidate() returns trigger language plpgsql set search_path='' as $$
begin
  delete from weft.consent_requests where company_id=new.company_id and new.id in (subject,responder);
  return new;
end $$;
revoke all on function weft.consent_invalidate() from public;
create trigger consent_move after update of name,site_id,merged_into,assignee on weft.contacts
  for each row when (old.name is distinct from new.name or old.site_id<>new.site_id or old.merged_into is distinct from new.merged_into or old.assignee<>new.assignee)
  execute function weft.consent_invalidate();

-- Retain all original binding checks. A receipt issued for a minor cannot
-- authorize a different subject or a replacement state, even via a plugin.
alter function weft.valid_evidence(uuid,text,jsonb) rename to bound_evidence;
create function weft.valid_evidence(subject uuid,purpose text,binding jsonb)
returns boolean language sql stable set search_path='' as $$
  select weft.bound_evidence($1,$2,$3) and not exists(
    select from weft.consent_receipts r where r.company_id=weft.require_company()
      and (r.proof=($3->>'proof')::uuid or r.state=($3->>'state')::uuid)
      and (weft.rights_pending(r.subject) or weft.rights_pending(r.responder) or r.subject<>$1 or r.state<>($3->>'state')::uuid or r.proof<>($3->>'proof')::uuid
        or ($3->>'version')::integer<>1 or ($3->>'proofVersion')::integer<>1
        or r.majority<=weft.tax_company_date(statement_timestamp())))
$$;
revoke all on function weft.valid_evidence(uuid,text,jsonb) from public;

create function weft.consent_status(c uuid,p weft.plugins,k text)
returns text language plpgsql stable set search_path='' as $$
declare e jsonb := p.manifest#>'{data,consentEvidence}'; f jsonb := e->'fields'; status text;
begin
  if exists(select from weft.consent_refusals where company_id=p.company_id and plugin=p.id and subject=c and purpose=k)
    then return 'no'; end if;
  select case when bool_or(weft.valid_evidence(c,k,jsonb_build_object('state',s.id,'version',s.version,
        'proof',d.id,'proofVersion',d.version))) then 'yes'
    when bool_or(r.majority<=weft.tax_company_date(statement_timestamp()) and s.version=1) then 'renew'
    when count(*)>0 then 'revoked' end into status
    from weft.plugin_company_records s
    join weft.record_subjects l on l.company_id=s.company_id and l.record_id=s.id and l.kind='plugin' and l.subject_id=c
    left join weft.plugin_company_records d on d.company_id=s.company_id and d.plugin=s.plugin
      and d.resource=e->>'proof' and d.record_key=s.value->>(f->>'proofRef')
    left join weft.consent_receipts r on r.company_id=s.company_id and r.state=s.id
    where s.company_id=p.company_id and s.plugin=p.id and s.resource=e->>'state' and s.value->>(f->>'purpose')=k;
  if status is not null then return status; end if;
  if p.manifest->'data'->'consentRequests'->k->'internalDeclaration'='true' and exists(
    select from weft.consent_declarations where company_id=p.company_id and subject=c and plugin=p.id and purpose=k and ended_at is null)
    then return 'declared'; end if;
  return 'none';
end $$;
revoke all on function weft.consent_status(uuid,weft.plugins,text) from public;

-- A responder is a reader, never a second evidence subject. The normal
-- site ceiling applies to both contacts. No additional write access.
alter function weft.company_link(uuid,uuid,boolean) rename to original_company_link;
create function weft.company_link(viewer uuid,item uuid,writing boolean) returns uuid
language sql stable set search_path='' as $$
  select case when r.id is null or writing then weft.original_company_link(viewer,item,writing)
    when a.site_id=any(weft.person_sites(viewer)) and a.merged_into is null and a.erased_at is null then
      coalesce(weft.original_company_link(viewer,item,false),
        case when weft.company_contact_allowed(viewer,a,true,false) and c.merged_into is null and c.erased_at is null
          and c.site_id=any(weft.person_sites(viewer)) then a.id end) end
    from (select weft.require_company() tenant) t
    left join weft.consent_receipts r on r.company_id=t.tenant and item in (r.proof,r.state)
    left join weft.contacts a on a.company_id=r.company_id and a.id=r.responder
    left join weft.contacts c on c.company_id=r.company_id and c.id=r.subject
$$;
revoke all on function weft.company_link(uuid,uuid,boolean) from public;

create function weft.consent_manager(viewer uuid) returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.user_roles u join weft.roles g on g.company_id=u.company_id and g.id=u.role_id
    where u.company_id=weft.require_company() and u.user_id=viewer and g.ready_key in ('owner','site_manager'))
$$;
revoke all on function weft.consent_manager(uuid) from public;

create function weft.consent_options(p_subject uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid := weft.require_web_credential();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('plugin',p.id,'pluginId',p.plugin_id,
    'purpose',k,'question',q#>>'{self,question}','guardian',q ? 'guardian' and weft.consent_manager(viewer),
    'status',weft.consent_status(c.id,p,k),
    'receipt',(select jsonb_build_object('id',r.id,'proof',r.proof,'state',r.state,'sha256',encode(r.digest,'hex'))
      from weft.consent_receipts r join weft.plugin_company_records s on s.company_id=r.company_id and s.id=r.state
      where r.company_id=p.company_id and s.plugin=p.id and r.subject=c.id
        and weft.valid_evidence(c.id,k,jsonb_build_object('state',s.id,'version',1,'proof',r.proof,'proofVersion',1))
      limit 1),'writable',weft.company_contact_allowed(viewer,c,true,true)))
    from weft.contacts c join weft.plugins p on p.company_id=c.company_id and p.state='enabled'
    cross join lateral jsonb_each(p.manifest#>'{data,consentRequests}') as request(k,q)
    where c.company_id=weft.require_company() and c.id=p_subject and c.merged_into is null and c.erased_at is null and c.kind='person'
      and (weft.company_contact_allowed(viewer,c,true,false) or
        (weft.audit_search_owner() and weft.company_contact_allowed(viewer,c,false,false)) or
        exists(select from weft.consent_receipts r join weft.plugin_company_records d on d.id=r.proof
          where r.company_id=p.company_id and d.plugin=p.id and r.subject=c.id and d.label=k
            and weft.company_link(viewer,r.proof,false) is not null))), '[]');
end $$;
revoke all on function weft.consent_options(uuid) from public;
grant execute on function weft.consent_options(uuid) to weft_business;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system)
  values ('core.consent.revoked',1,'contact','{policy}');
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields) values
  ('core.consent.declared',1,'contact','{}',365,'contact','update','{notes}');

create function weft.consent_declare(p_subject uuid,p_plugin uuid,p_purpose text,p_reason text,
  p_session uuid,p_token bytea,p_batch text) returns boolean
language plpgsql security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); viewer uuid := weft.import_require_owner();
  p weft.plugins; fact uuid:=gen_random_uuid(); declaration uuid;
begin
  perform weft.lock_team(tenant);
  if p_session is not null then
    if p_batch is null then return false; end if;
    perform weft.import_require_open_session(p_session,p_token,null,p_batch);
  end if;
  select * into p from weft.plugins where company_id=tenant and id=p_plugin and state='enabled'
    and manifest->'data'->'consentRequests'->p_purpose->'internalDeclaration'='true' for share;
  if not found then return false; end if;
  perform from weft.contacts c where c.company_id=tenant and c.id=p_subject and c.kind='person'
    and c.merged_into is null and c.erased_at is null and weft.company_contact_allowed(viewer,c,false,true)
    and exists(select from weft.import_records i where i.company_id=tenant and i.target_kind='contact'
      and i.target_id=c.id and i.outcome in ('applied','updated','skipped')
      and (p_session is null or i.session_id=p_session)) for update;
  if not found or weft.rights_pending(p_subject) or weft.consent_status(p_subject,p,p_purpose)<>'none'
    or exists(select from weft.consent_declarations where company_id=tenant and subject=p_subject
      and plugin=p_plugin and purpose=p_purpose) then return false; end if;
  insert into weft.consent_declarations(company_id,subject,plugin,purpose,declared_by,reason)
    values(tenant,p_subject,p_plugin,p_purpose,viewer,p_reason) returning id into declaration;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.consent.declared',1,'contact',p_subject,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.consent.declared',1,'contact',p_subject,
    jsonb_build_object('declaration',declaration,'installation',p_plugin,'purpose',p_purpose,'reason',p_reason,'import',p_session));
  perform weft.close_attempt_row(fact);
  return true;
end $$;
revoke all on function weft.consent_declare(uuid,uuid,text,text,uuid,bytea,text) from public;
grant execute on function weft.consent_declare(uuid,uuid,text,text,uuid,bytea,text) to weft_business;

create function weft.consent_file(p_receipt uuid) returns bytea
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  return (select r.body from weft.consent_receipts r
    join weft.contacts c on c.company_id=r.company_id and c.id=r.subject and c.merged_into is null and c.erased_at is null
    join weft.plugin_company_records d on d.company_id=r.company_id and d.id=r.proof
    join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin and p.state='enabled'
    where r.company_id=weft.require_company() and r.id=p_receipt
      and (weft.company_link(viewer,d.id,false) is not null or
        (weft.audit_search_owner() and weft.company_contact_allowed(viewer,c,false,false)
          and exists(select from weft.contacts a where a.company_id=c.company_id and a.id=r.responder
            and a.site_id=any(weft.person_sites(viewer)))))
      and d.value->>'sha256'=encode(sha256(r.body),'hex') and r.digest=sha256(r.body));
end $$;
revoke all on function weft.consent_file(uuid) from public;
grant execute on function weft.consent_file(uuid) to weft_business;

create index consent_expiry on weft.consent_requests(company_id,expires_at);
create function weft.expire_consent() returns void language sql set search_path='' as $$
  delete from weft.consent_requests where company_id=weft.require_company() and id in (
    select id from weft.consent_requests where company_id=weft.require_company()
      and expires_at<=statement_timestamp() order by expires_at limit 100 for update skip locked);
$$;
revoke all on function weft.expire_consent() from public;
alter function weft.sweep_plugins() rename to sweep_plugin_installations;
revoke all on function weft.sweep_plugin_installations() from weft_jobs;
create function weft.sweep_plugins() returns integer language plpgsql security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  perform weft.expire_consent();
  return weft.sweep_plugin_installations();
end $$;
revoke all on function weft.sweep_plugins() from public;
grant execute on function weft.sweep_plugins() to weft_jobs;

-- Only a shared, operator-visible given name is eligible for a family page.
-- Never infer a compound name from the rest of the contact's display name.
create function weft.consent_given_name(viewer uuid,c weft.contacts) returns text
language sql stable set search_path='' as $$
  select coalesce((
    select btrim(v.data#>>'{}') from weft.contact_custom_values v
    join weft.contact_custom_fields f on f.company_id=v.company_id and f.id=v.field_id
    where v.company_id=c.company_id and v.contact_id=c.id and f.key='given_name'
      and f.grant_field='custom_fields' and f.grant_field=any(weft.contact_custom_mask(viewer,c.id))
      and jsonb_typeof(v.data)='string' and length(btrim(v.data#>>'{}')) between 1 and 200
      and (v.data#>>'{}') !~ '[[:cntrl:]]'
  ),substring(c.name from '[^[:space:]]+'))
$$;
revoke all on function weft.consent_given_name(uuid,weft.contacts) from public;

-- Lock in installation, contact, capability order for issue, revoke and use.
create function weft.consent_issue(p_subject uuid,p_plugin uuid,p_purpose text,p_channel text,p_role text,
  p_responder uuid,p_birth date,p_hash bytea,p_review boolean) returns uuid
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  p weft.plugins; c weft.contacts; revision uuid; majority date; previous text;
  ticket uuid:=gen_random_uuid(); given text;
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
  if weft.rights_pending(p_subject) or weft.rights_pending(p_responder) then return null; end if;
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
  if p_role in ('parent','soleParent') and p_channel<>'message' then
    given:=weft.consent_given_name(viewer,c);
    if given is null then return null; end if;
  end if;
  delete from weft.consent_requests where company_id=tenant and plugin=p_plugin and subject=p_subject and purpose=p_purpose;
  insert into weft.consent_requests(id,company_id,plugin,purpose,subject,token_hash,operator,site,responder,
    role,relation_revision,majority,channel,card_hash,previous,expires_at)
  values(ticket,tenant,p.id,p_purpose,c.id,case when p_channel='message' then sha256(convert_to(ticket::text,'UTF8')) else p_hash end,viewer,c.site_id,p_responder,p_role,revision,majority,p_channel,
    sha256(convert_to(p.manifest::text||coalesce(given,''),'UTF8')),previous,
    clock_timestamp()+case when p_channel='tablet' then interval '10 minutes' else interval '24 hours' end);
  return ticket;
end $$;
revoke all on function weft.consent_issue(uuid,uuid,text,text,text,uuid,date,bytea,boolean) from public;
grant execute on function weft.consent_issue(uuid,uuid,text,text,text,uuid,date,bytea,boolean) to weft_business;

create function weft.consent_answer(p_hash bytea,p_answer boolean,p_message text,p_next bytea) returns jsonb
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
  select case when r.role in ('parent','soleParent') and r.channel<>'message'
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
  if not found or weft.rights_pending(r.subject) or weft.rights_pending(r.responder) or r.expires_at<=instant or r.majority<=weft.tax_company_date(instant)
    or (r.role='self' and exists(select from weft.consent_receipts m where m.company_id=tenant
      and m.subject=r.subject and m.majority>weft.tax_company_date(instant)))
    or r.previous<>weft.consent_status(r.subject,p,r.purpose)
    or (r.channel='message')<>(p_message is not null)
    or (p_message is not null and p_message !~ '^[A-Za-z0-9._:-]{1,200}$') then return null; end if;
  q:=p.manifest->'data'->'consentRequests'->r.purpose;
  copy:=case when r.role='self' and r.previous in ('renew','declared')
    then coalesce(q->r.previous,q->r.role) else q->r.role end;
  if given is not null then
    copy:=jsonb_set(copy,'{question}',to_jsonb(given||' · '||(copy->>'question')));
  end if;
  if p_answer is null then
    return jsonb_build_object('text',copy,'version',q->'version','theme',weft.company_theme_values(tenant),'illustration',q->'illustration',
      'previous',case when r.previous='yes' then 'yes' when r.previous in ('no','revoked') then 'no' end);
  end if;
  e:=p.manifest#>'{data,consentEvidence}'; f:=e->'fields';
  delete from weft.consent_requests where company_id=tenant and id=r.id;
  if not p_answer then
    update weft.consent_declarations set ended_at=instant,ended_by='no'
      where company_id=tenant and subject=r.subject and plugin=p.id and purpose=r.purpose and ended_at is null;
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
    return jsonb_build_object('confirmation',copy->'no','tablet',r.channel='tablet');
  end if;
  -- The link trigger reconciles positive evidence from every entry point.
  if r.previous<>'yes' then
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
  -- Short-lived, separate review capability. Never refresh the original deadline.
  if p_next is not null and r.channel in ('link','qr') then
    r.token_hash:=p_next; r.previous:='yes'; r.id:=gen_random_uuid();
    insert into weft.consent_requests select r.*;
  end if;
  return jsonb_build_object('confirmation',copy->'yes','tablet',r.channel='tablet',
    'reviewable',r.channel in ('link','qr'));
end $$;
revoke all on function weft.consent_answer(bytea,boolean,text,bytea) from public;
grant execute on function weft.consent_answer(bytea,boolean,text,bytea) to weft_business;

create function weft.consent_cancel_confirmation() returns trigger language plpgsql set search_path='' as $$
begin
  update weft.consent_receipts set service_confirmation='cancelled' where company_id=new.company_id and state=new.id;
  return new;
end $$;
revoke all on function weft.consent_cancel_confirmation() from public;
create trigger consent_cancel_confirmation after update of value,version on weft.plugin_company_records
  for each row execute function weft.consent_cancel_confirmation();

-- Other plugin workflows may write or revoke a state directly. Check both
-- link orders. Never re-open a historical declaration when a record goes away.
create function weft.consent_reconcile() returns trigger language plpgsql set search_path='' as $$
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
    if hit.valid or hit.revoked then
      update weft.consent_declarations set ended_at=clock_timestamp(),
        ended_by=case when hit.valid then 'yes' else 'revoked' end
        where company_id=hit.company_id and subject=hit.subject_id and plugin=hit.plugin
          and purpose=hit.purpose and ended_at is null;
      if hit.valid then
        delete from weft.consent_refusals where company_id=hit.company_id and subject=hit.subject_id
          and plugin=hit.plugin and purpose=hit.purpose;
      end if;
    end if;
  end loop;
  return new;
end $$;
revoke all on function weft.consent_reconcile() from public;
create trigger consent_links after insert or update on weft.record_subjects for each row
  when (new.kind='plugin' and new.ended_at is null) execute function weft.consent_reconcile();
create trigger consent_changes after update of value on weft.plugin_company_records for each row
  execute function weft.consent_reconcile();

-- Internal display has its own projection. No evidence key, notes, reason or
-- unscoped subject lookup crosses the plugin boundary.
alter function weft.plugin_records_declared(jsonb) rename to plugin_record_grants;
create function weft.plugin_records_declared(p_card jsonb) returns boolean
language sql stable set search_path='' as $$
  select weft.plugin_record_grants(p_card) or exists (
    select from jsonb_each(p_card#>'{data,consentRequests}') card
      where card.value->'internalDeclaration'='true')
$$;
revoke all on function weft.plugin_records_declared(jsonb) from public;

create function weft.consent_internal(p_token bytea,p_plugin text,p_subject uuid,p_purpose text)
returns boolean language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); ctx weft.plugin_contexts;
begin
  ctx:=weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_subject,clock_timestamp());
  if ctx.id is null or cardinality(ctx.plugin_chain)<>1 then return null; end if;
  return (select weft.consent_status(c.id,p,p_purpose)='declared'
    from weft.plugins p join weft.contacts c on c.company_id=p.company_id
    where p.company_id=weft.require_company() and p.plugin_id=p_plugin and p.state='enabled'
      and p.manifest->'data'->'consentRequests'->p_purpose->'internalDeclaration'='true'
      and c.id=p_subject and c.merged_into is null and c.erased_at is null and weft.company_contact_allowed(viewer,c,true,false));
end $$;
revoke all on function weft.consent_internal(bytea,text,uuid,text) from public;
grant execute on function weft.consent_internal(bytea,text,uuid,text) to weft_business;

-- Personal rights. Each request is private to the subject and responder.
-- A family receipt is shared. It needs review before disclosure or erasure.
do $$
declare tab text;
begin
  foreach tab in array array['consent_requests','consent_refusals','consent_receipts','consent_declarations'] loop
    execute format('create trigger rights_lock before insert or update or delete on weft.%I
      for each statement execute function weft.rights_write_lock()',tab);
    execute format('create trigger rights_guard before insert or update on weft.%I
      for each row execute function weft.guard_erased(''subject'',''responder'')',tab);
  end loop;
end $$;

create function weft.own_consent_record(person uuid,item uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.consent_receipts r where r.company_id=weft.require_company()
    and r.subject=person and r.responder=person and item in (r.proof,r.state)
    and not weft.rights_shared(person,'plugin',r.proof) and not weft.rights_shared(person,'plugin',r.state))
$$;
revoke all on function weft.own_consent_record(uuid,uuid) from public;

create function weft.consent_export(people uuid[]) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'requests',array(select jsonb_build_object('purpose',purpose,'expires',expires_at,'channel',channel)
      from weft.consent_requests where company_id=weft.require_company() and subject=any(people) and subject=responder),
    'receipts',array(select jsonb_build_object('file',encode(r.body,'base64'),'sha256',encode(r.digest,'hex'),
        'revoked',s.value->(p.manifest#>>'{data,consentEvidence,fields,revoked}'))
      from weft.consent_receipts r join weft.plugin_company_records s on s.company_id=r.company_id and s.id=r.state
      join weft.plugins p on p.company_id=s.company_id and p.id=s.plugin
      where r.company_id=weft.require_company() and r.subject=any(people) and weft.own_consent_record(r.subject,r.state)),
    'refusals',array(select jsonb_build_object('purpose',purpose,'at',decided_at,'version',version)
      from weft.consent_refusals where company_id=weft.require_company() and subject=any(people)),
    'declarations',array(select jsonb_build_object('purpose',purpose,'at',declared_at,'reason',reason,
        'endedAt',ended_at,'endedBy',ended_by)
      from weft.consent_declarations where company_id=weft.require_company() and subject=any(people)))
$$;
revoke all on function weft.consent_export(uuid[]) from public;

-- Extend the guarded rights entry points in place. Fail the migration if a
-- previous guard changed. Recovery uses these same hold and erasure routines.
do $migration$
declare patch record; definition text;
begin
  for patch in select * from (values
    ('rights_modules', $old$s.kind in ('sales_revision','plugin')$old$,
      $new$s.kind='sales_revision' or (s.kind='plugin' and not weft.own_consent_record($1,s.record_id))$new$),
    ('rights_modules', $old$union all select 'plugin' from weft.plugin_data$old$,
      $new$union all select 'plugin' from weft.consent_receipts where company_id=weft.require_company()
        and $1 in (subject,responder) and not weft.own_consent_record($1,state)
      union all select 'plugin' from weft.plugin_data$new$),
    ('person_request', $old$(s.kind='plugin' or weft.rights_shared$old$,
      $new$((s.kind='plugin' and not weft.own_consent_record(s.subject_id,s.record_id)) or weft.rights_shared$new$),
    ('person_request', $old$perform weft.rights_trace(p_subject,'exported');$old$,
      $new$review:=review or exists(select from weft.consent_receipts where company_id=tenant
        and responder=any(visible) and subject<>responder)
        or exists(select from weft.consent_requests where company_id=tenant and subject<>responder
          and (subject=any(visible) or responder=any(visible)));
      perform weft.rights_trace(p_subject,'exported');$new$),
    ('person_request', $old$'merged',array(select$old$,
      $new$'consents',weft.consent_export(visible),
      'merged',array(select$new$),
    ('hold_subject', $old$update weft.private_assets a set$old$,
      $new$delete from weft.consent_requests where company_id=tenant and p_subject in (subject,responder);
      update weft.private_assets a set$new$),
    ('erase_subject', $old$delete from weft.record_subjects where company_id=tenant and subject_id=p_subject;$old$,
      $new$-- Keep only closed history without personal free text and the minimal refusal on the erased identity.
      update weft.consent_declarations set reason='—',ended_at=coalesce(ended_at,clock_timestamp()),
        ended_by=coalesce(ended_by,'revoked') where company_id=tenant and subject=p_subject;
      delete from weft.plugin_company_records d using weft.consent_receipts r
        where d.company_id=tenant and r.company_id=tenant and r.subject=p_subject and r.responder=p_subject
          and d.id in (r.proof,r.state);
      delete from weft.record_subjects where company_id=tenant and subject_id=p_subject;$new$)
  ) changes(fn,needle,replacement) loop
    select pg_get_functiondef(p.oid) into strict definition from pg_proc p
      where p.pronamespace='weft'::regnamespace and p.proname=patch.fn;
    if strpos(definition,patch.needle)=0 then raise exception 'Missing rights guard in %',patch.fn; end if;
    execute replace(definition,patch.needle,patch.replacement);
  end loop;
end $migration$;
