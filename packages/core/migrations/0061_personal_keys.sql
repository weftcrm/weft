-- SPDX-License-Identifier: AGPL-3.0-only
-- A separate nonce namespace keeps key forms independent of OAuth requests.
create table weft.assistant_key_forms (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  person uuid not null,
  session_id uuid not null,
  credential_version integer not null,
  expires timestamptz not null default clock_timestamp()+interval '10 minutes',
  unique(company_id,id)
);
create index key_form_expiry on weft.assistant_key_forms(company_id,expires);
create index key_form_person on weft.assistant_key_forms(company_id,person,expires);
alter table weft.assistant_key_forms enable row level security;
alter table weft.assistant_key_forms force row level security;
create policy tenant on weft.assistant_key_forms using (company_id=weft.current_company_id());

create function weft.assistant_key_form() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
  proof weft.session_proofs := weft.current_proof();
  nonce uuid;
begin
  if not weft.assistant_enrollable(me) then return '{"outcome":"not_enrollable"}'; end if;
  perform pg_advisory_xact_lock(hashtextextended('key-forms:'||me,0));
  if (select count(*) from weft.assistant_key_forms where company_id=proof.company_id
      and person=me and expires>statement_timestamp())>=10 then return '{"outcome":"limit"}'; end if;
  insert into weft.assistant_key_forms(company_id,person,session_id,credential_version)
    select proof.company_id,me,s.id,s.credential_version from weft_auth.sessions s
    where s.id=proof.session_id returning id into nonce;
  return jsonb_build_object('nonce',nonce);
end $$;

create function weft.assistant_key_cancel(p_nonce uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
begin
  delete from weft.assistant_key_forms where company_id=weft.require_company() and id=p_nonce
    and person=me and session_id=(weft.current_proof()).session_id;
end $$;

create function weft.assistant_key_lock(p_nonce uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
  company uuid := weft.require_company();
  form weft.assistant_key_forms;
  version integer;
begin
  perform weft.lock_team(company);
  select * into form from weft.assistant_key_forms where company_id=company and id=p_nonce
    and person=me and session_id=(weft.current_proof()).session_id and expires>clock_timestamp() for update;
  if not found then return null; end if;
  perform from weft_auth.sessions where id=form.session_id for share;
  select credential_version into version from weft_auth.users where id=me for share;
  if version is distinct from form.credential_version then return null; end if;
  perform weft.require_open_session();
  perform from weft_auth.two_factors where user_id=me for update;
  if form.expires<=clock_timestamp() then return null; end if;
  return pg_current_xact_id()::text;
end $$;

-- Authenticate the sign-in process's match against the locked factor and
-- every key parameter. Only a digest of the random bearer reaches issuance.
create function weft.assistant_key_issue(p_nonce uuid,p_name text,p_level text,p_days integer,
  p_step bigint,p_check bytea,p_hash bytea,p_locale text) returns text
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
  company uuid := weft.require_company();
  f weft_auth.two_factors;
  tx text;
  version integer;
  issued timestamptz;
  deadline timestamptz;
  connection_id uuid;
begin
  if weft.oauth_client_name(p_name) is not true or p_level is null or p_level not in ('read','write')
    or p_days is null or p_days not between 1 and 30 or p_step is null
    or p_hash is null or octet_length(p_hash)<>32 or p_locale is null or p_locale not in ('en','it')
    then return 'invalid_request'; end if;
  tx := weft.assistant_key_lock(p_nonce);
  if tx is null then return 'invalid_request'; end if;
  select * into f from weft_auth.two_factors where user_id=me;
  if not found or f.locked_at is not null or f.failed_attempts>=5 then return 'not_enrollable'; end if;
  if p_check is distinct from sha256(f.secret||sha256(convert_to(
    'key:'||tx||':'||p_nonce||':'||p_name||':'||p_level||':'||p_days||':'||
    p_step||':'||encode(p_hash,'hex')||':'||p_locale,'UTF8'))) then return 'invalid_request'; end if;
  if p_step<=coalesce(f.last_step,-1) or
    p_step not between floor(extract(epoch from clock_timestamp())/30)-1
      and floor(extract(epoch from clock_timestamp())/30)+1 then
    update weft_auth.two_factors set failed_attempts=failed_attempts+1,
      locked_at=case when failed_attempts+1>=5 then clock_timestamp() end where user_id=me;
    return 'wrong_code';
  end if;
  update weft_auth.two_factors set failed_attempts=0,last_step=p_step where user_id=me;
  delete from weft.assistant_key_forms where id=p_nonce returning credential_version into strict version;
  if not weft.assistant_enrollable(me) then return 'not_enrollable'; end if;
  issued := clock_timestamp();
  deadline := issued + p_days * interval '24 hours';
  insert into weft.assistant_connections(company_id,person,label,kind,level,state,credential_version,
      generation,consented_at,expires_at,ui_locale)
    values(company,me,p_name,'key',p_level,'live',version,f.assistant_generation,issued,deadline,p_locale)
    returning id into connection_id;
  insert into weft.assistant_tokens(company_id,connection,token_hash,audience,expires_at,read_only)
    values(company,connection_id,p_hash,'mcp',deadline,p_level='read');
  return 'issued';
end $$;

revoke all on function weft.assistant_key_form(),weft.assistant_key_cancel(uuid),weft.assistant_key_lock(uuid),
  weft.assistant_key_issue(uuid,text,text,integer,bigint,bytea,bytea,text) from public;
grant execute on function weft.assistant_key_form(),weft.assistant_key_cancel(uuid),weft.assistant_key_lock(uuid),
  weft.assistant_key_issue(uuid,text,text,integer,bigint,bytea,bytea,text) to weft_business;

create trigger announce_key after insert on weft.assistant_connections
  for each row when (new.kind='key' and new.state='live') execute function weft.announce_connection();

alter function weft.sweep_assistants() rename to sweep_assistant_requests;
revoke all on function weft.sweep_assistant_requests() from weft_jobs;
create function weft.sweep_assistants() returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer := weft.sweep_assistant_requests();
begin
  delete from weft.assistant_key_forms where id in (select id from weft.assistant_key_forms
    where expires<=clock_timestamp() order by expires limit 1000 for update skip locked);
  return n;
end $$;
revoke all on function weft.sweep_assistants() from public;
grant execute on function weft.sweep_assistants() to weft_jobs;

create or replace function weft.assistant_settings() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
  owner boolean := weft.assistant_owner(me);
begin
  return jsonb_build_object('enabled',(select assistants_enabled from weft.companies where id=weft.require_company()),
    'owner',owner,'eligible',weft.assistant_enrollable(me),
    'roles',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'readyKey',ready_key,
      'allowed',assistants_allowed) order by ready_key,name) from weft.roles where owner),'[]'),
    'connections',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'person',c.person,
      'label',c.label,'origin',c.callback_origin,'level',c.level,'lastUse',h.day,
      'kind',c.kind,'expiresAt',c.expires_at) order by c.consented_at desc)
      from weft.assistant_connections c left join weft.assistant_connection_use h on h.connection=c.id
      where (owner or c.person=me) and c.state='live' and weft.assistant_usable(c.id)),'[]'));
end $$;

-- Only expose the connection type when the viewer can see the actor.
create or replace function weft.actor_details(p_viewer uuid,p_person uuid,p_connection uuid) returns jsonb
language plpgsql stable set search_path = '' as $$
declare person_name text;
  attribution jsonb;
begin
  if p_person is not null then person_name := weft.person_name_for(p_viewer,p_person); end if;
  if person_name is not null and p_connection is not null then
    select jsonb_build_object('actorName',person_name,'assistantLabel',c.label,'assistantKind',c.kind)
      into strict attribution from weft.assistant_connections c
      where c.id=p_connection and c.company_id=weft.require_company() and c.person=p_person;
    return attribution;
  end if;
  return jsonb_build_object('actorName',person_name);
end $$;

-- Add display data only after the existing review has checked ownership
-- and validity. Keep the approved snapshot and its digest unchanged.
alter function weft.review_confirmation(uuid,text,text,text) rename to review_confirmation_base;
revoke all on function weft.review_confirmation_base(uuid,text,text,text) from weft_business;
create function weft.review_confirmation(p_id uuid,p_decision text,p_nonce text,p_digest text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare result jsonb := weft.review_confirmation_base(p_id,p_decision,p_nonce,p_digest);
  me uuid := weft.require_web_credential();
begin
  if result ? 'view' then
    return result || (select weft.actor_details(me,me,r.connection) - 'assistantLabel'
      from weft.assistant_confirmations r where r.company_id=weft.require_company() and r.id=p_id);
  end if;
  return result;
end $$;
revoke all on function weft.review_confirmation(uuid,text,text,text) from public;
grant execute on function weft.review_confirmation(uuid,text,text,text) to weft_business;

alter function weft.notification_view(uuid,weft.notifications) rename to notification_without_key_details;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language plpgsql stable set search_path = '' as $$
declare result jsonb := weft.notification_without_key_details(p_person,p_notification);
begin
  if result is not null and p_notification.kind in ('assistant_connected','assistant_confirmation')
      and p_notification.recipient=p_person then
    return result || weft.actor_details(p_person,p_person,p_notification.connection);
  end if;
  return result;
end $$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;
