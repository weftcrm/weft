-- SPDX-License-Identifier: AGPL-3.0-only
-- Accept one consistent spelling at registration and again for existing clients.
create function weft.oauth_client_name(label text) returns boolean
language sql immutable strict set search_path = '' as $$
  select label collate "C" ~ '^[A-Za-z0-9À-ÖØ-öø-ÿ][A-Za-z0-9À-ÖØ-öø-ÿ ._+&()''’#-]{0,199}$'
    and label not like '%  %' and right(label,1)<>' '
$$;
revoke all on function weft.oauth_client_name(text) from public;

-- Localhost uses the registered port. Only literal HTTP loopback addresses
-- can select another port during authorization.
create or replace function weft.oauth_register(p_name text,p_redirects text[],p_source bytea) returns uuid
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  result uuid;
  cutoff timestamptz;
begin
  if weft.oauth_client_name(p_name) is not true then return null; end if;
  if p_source is null or octet_length(p_source)<>32 or array_ndims(p_redirects) is distinct from 1 or exists (
    select from unnest(p_redirects) u where u is null or octet_length(u)>2048 or
      u !~ '^(https://[^/@#[:space:]]+|http://(localhost|127[.]0[.]0[.]1|\[::1\])(:[0-9]+)?)/[^#[:space:]]*$'
  ) then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('oauth-register:'||company,0));
  cutoff := clock_timestamp()-interval '1 hour';
  if exists(select from weft.oauth_clients where company_id=company
      having count(*)>=300 or count(*) filter(where created_at>cutoff)>=60
      or count(*) filter(where created_at>cutoff and source=p_source)>=10) then return null; end if;
  insert into weft.oauth_clients(company_id,name,redirects,source)
    values(company,p_name,p_redirects,p_source) returning id into result;
  return result;
end $$;

-- Expiration limits first use. A verified second use still ends a live grant.
create or replace function weft.oauth_redeem(p_client uuid,p_code bytea,p_verifier text,p_resource text,
  p_redirect text,p_access bytea,p_next bytea) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  target uuid;
  c weft.assistant_connections;
  g weft.oauth_grants;
begin
  select connection into target from weft.oauth_grants where code_hash=p_code and client=p_client;
  if not found then return null; end if;
  perform weft.lock_team(company);
  select * into c from weft.assistant_connections where id=target for update;
  select * into g from weft.oauth_grants where connection=target and code_hash=p_code for update;
  if not found or g.client is distinct from p_client or g.resource is distinct from p_resource
    or (p_redirect is not null and p_redirect<>g.redirect_uri)
    or p_verifier is null or p_verifier !~ '^[A-Za-z0-9._~-]{43,128}$'
    or g.challenge<>sha256(convert_to(p_verifier,'UTF8')) then return null; end if;
  if g.redeemed_at is not null then
    if c.state='live' then perform weft.oauth_reuse(c); end if;
    return null;
  end if;
  if g.issued_at+interval '10 minutes'<=clock_timestamp() or c.state<>'pending' or c.level<>g.granted or c.expires_at<=clock_timestamp()
    or c.consented_at+interval '10 minutes'<=clock_timestamp()
    or not weft.assistant_enrollable(c.person) or not exists(
      select from weft_auth.users u join weft_auth.two_factors f on f.user_id=u.id
       where u.id=c.person and u.credential_version=c.credential_version and f.assistant_generation=c.generation)
    then return null; end if;
  update weft.assistant_connections set state='live' where id=c.id;
  update weft.oauth_grants set redeemed_at=clock_timestamp() where id=g.id;
  return weft.oauth_mint(c,g.id,g.granted,p_access,p_next);
end $$;

alter table weft.assistant_connections
  add column callback_origin text,
  add column ui_locale text check (ui_locale in ('en','it'));

-- Keep request IDs independently of session deletion, denial or grant cleanup.
create table weft.oauth_requests (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  rid bytea not null check(octet_length(rid)=12),
  person uuid not null,
  session_id uuid not null,
  credential_version integer not null,
  client uuid not null,
  redirect_uri text not null check(octet_length(redirect_uri) between 1 and 2048),
  resource text not null check(resource ~ '^https://[^/?#]+/mcp$'),
  challenge bytea not null check(octet_length(challenge)=32),
  requested text not null check(requested in ('read','write')),
  state text check(octet_length(state)<=1024),
  nonce uuid default gen_random_uuid(),
  expires timestamptz not null,
  unique(company_id,id), unique(company_id,rid)
);
create index oauth_person_expiry on weft.oauth_requests(company_id,person,expires);
create index oauth_expiry on weft.oauth_requests(company_id,expires);
alter table weft.oauth_requests enable row level security;
alter table weft.oauth_requests force row level security;
create policy tenant on weft.oauth_requests using (company_id=weft.current_company_id());

create function weft.oauth_client(p_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('redirects',redirects,'known',last_consent is not null)
    from weft.oauth_clients where company_id=weft.require_company() and id=p_id
    and weft.oauth_client_name(name)
    and (last_consent is not null or created_at+interval '1 hour'>clock_timestamp())
$$;
revoke all on function weft.oauth_client(uuid) from public;
grant execute on function weft.oauth_client(uuid) to weft_runtime;

create function weft.oauth_continue(p_rid bytea,p_client uuid,p_uri text,p_resource text,
  p_challenge bytea,p_requested text,p_state text,p_expires timestamptz) returns boolean
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
  proof weft.session_proofs := weft.current_proof();
begin
  if p_expires<=clock_timestamp() or p_expires>clock_timestamp()+interval '10 minutes' then return false; end if;
  -- Share a quota across the person's sessions. Consumed rows must survive
  -- until their cookie expires, so they also count against the limit.
  perform pg_advisory_xact_lock(hashtextextended('oauth-requests:'||me,0));
  if (select count(*) from weft.oauth_requests where company_id=proof.company_id
      and person=me and expires>statement_timestamp())>=10 then return null; end if;
  insert into weft.oauth_requests(company_id,rid,person,session_id,credential_version,client,
    redirect_uri,resource,challenge,requested,state,expires)
    select proof.company_id,p_rid,me,s.id,s.credential_version,p_client,
      p_uri,p_resource,p_challenge,p_requested,p_state,p_expires
    from weft_auth.sessions s where s.id=proof.session_id and exists (
      select from weft.oauth_clients c cross join lateral unnest(c.redirects) u
        where c.id=p_client and weft.oauth_client_name(c.name) and (c.last_consent is not null or c.created_at+interval '1 hour'>clock_timestamp())
        and (u=p_uri or
          regexp_replace(u,'^(http://(127[.]0[.]0[.]1|\[::1\])):[0-9]+/','\1/') =
          regexp_replace(p_uri,'^(http://(127[.]0[.]0[.]1|\[::1\])):[0-9]+/','\1/'))
    ) on conflict(company_id,rid) do nothing;
  return found;
end $$;

create function weft.oauth_review(p_rid bytea) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
begin
  return (select jsonb_build_object('name',c.name,'origin',split_part(r.redirect_uri,'/',1)||'//'||
      split_part(r.redirect_uri,'/',3),'level',r.requested,'nonce',r.nonce,'eligible',weft.assistant_enrollable(me))
    from weft.oauth_requests r join weft.oauth_clients c on c.id=r.client
    where r.rid=p_rid and r.session_id=(weft.current_proof()).session_id and r.person=me
      and r.expires>clock_timestamp() and r.nonce is not null);
end $$;

-- Take the same locks before matching in the sign-in process and at the
-- issuance boundary. Returning a transaction id confers no authority.
create function weft.oauth_consent_lock(p_rid bytea,p_nonce uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  me uuid := weft.require_web_credential();
  r weft.oauth_requests;
  version integer;
begin
  perform weft.lock_team(company);
  select * into r from weft.oauth_requests where company_id=company and rid=p_rid
    and person=me and session_id=(weft.current_proof()).session_id and nonce=p_nonce
    and expires>clock_timestamp() for update;
  if not found then return null; end if;
  perform from weft_auth.sessions where id=r.session_id for share;
  select credential_version into version from weft_auth.users where id=me for share;
  if version is distinct from r.credential_version then return null; end if;
  perform weft.require_open_session();
  perform from weft_auth.two_factors where user_id=me for update;
  if r.expires<=clock_timestamp() then return null; end if;
  return pg_current_xact_id()::text;
end $$;

-- Only the sign-in process can read the sealed factor. Authenticate its
-- match against the locked row, the transaction, form and exact proposed
-- grant. No value supplied by the browser alone can assert a matched step.
create function weft.oauth_consent_issue(p_rid bytea,p_nonce uuid,p_level text,p_step bigint,
  p_check bytea,p_code bytea,p_locale text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  me uuid := weft.require_web_credential();
  r weft.oauth_requests;
  f weft_auth.two_factors;
  app weft.oauth_clients;
  granted text;
  connection_id uuid;
  answer jsonb;
  invalid constant jsonb := '{"outcome":"invalid_request"}';
begin
  if p_level is null or p_level not in ('deny','read','write')
    or weft.oauth_consent_lock(p_rid,p_nonce) is null then return invalid; end if;
  select * into strict r from weft.oauth_requests where company_id=company and rid=p_rid;
  select * into app from weft.oauth_clients where id=r.client
    and (last_consent is not null or created_at+interval '1 hour'>clock_timestamp());
  if not found or r.expires<=clock_timestamp() then return invalid; end if;
  answer := jsonb_build_object('redirect',r.redirect_uri,'state',r.state);
  if p_level='deny' then
    update weft.oauth_requests set nonce=null where id=r.id;
    if app.last_consent is null then return '{"outcome":"declined"}'; end if;
    return answer||'{"outcome":"access_denied"}'::jsonb;
  end if;
  select * into f from weft_auth.two_factors where user_id=me for update;
  if not found or f.locked_at is not null or f.failed_attempts>=5 then
    return '{"outcome":"not_enrollable"}';
  end if;
  if r.expires<=clock_timestamp() or p_code is null or octet_length(p_code)<>32
    or p_locale is null or p_locale not in ('en','it') or p_step is null
    or p_check is distinct from sha256(f.secret||sha256(convert_to(
      'consent:'||pg_current_xact_id()::text||':'||encode(r.rid,'hex')||':'||r.nonce||':'||
      p_level||':'||p_step||':'||encode(p_code,'hex'),'UTF8'))) then return invalid; end if;
  if p_step<=coalesce(f.last_step,-1) or
    p_step not between floor(extract(epoch from clock_timestamp())/30)-1
      and floor(extract(epoch from clock_timestamp())/30)+1 then
    update weft_auth.two_factors set failed_attempts=failed_attempts+1,
      locked_at=case when failed_attempts+1>=5 then clock_timestamp() end where user_id=me;
    return '{"outcome":"wrong_code"}';
  end if;
  update weft_auth.two_factors set failed_attempts=0,last_step=p_step where user_id=me;
  update weft.oauth_requests set nonce=null where id=r.id;
  if not weft.assistant_enrollable(me) then return '{"outcome":"not_enrollable"}'; end if;
  granted := case when r.requested='read' then 'read' else p_level end;
  insert into weft.assistant_connections(company_id,person,label,kind,level,state,credential_version,
      generation,consented_at,expires_at,callback_origin,ui_locale)
    values(company,me,app.name,'access',granted,'pending',r.credential_version,f.assistant_generation,
      clock_timestamp(),clock_timestamp()+interval '2160 hours',
      split_part(r.redirect_uri,'/',1)||'//'||split_part(r.redirect_uri,'/',3),p_locale)
    returning id into connection_id;
  insert into weft.oauth_grants(company_id,rid,client,connection,resource,redirect_uri,challenge,
      code_hash,requested,granted)
    values(company,r.rid,r.client,connection_id,r.resource,r.redirect_uri,r.challenge,p_code,r.requested,granted);
  return answer||'{"outcome":"code"}'::jsonb;
end $$;

create function weft.assistant_owner(p_person uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists(select from weft.user_roles u join weft.roles r on r.id=u.role_id
    where u.company_id=weft.require_company() and u.user_id=p_person and r.ready_key='owner')
$$;
revoke all on function weft.assistant_owner(uuid) from public;

create function weft.assistant_settings() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
  owner boolean := weft.assistant_owner(me);
begin
  return jsonb_build_object('enabled',(select assistants_enabled from weft.companies where id=weft.require_company()),
    'owner',owner,'eligible',weft.assistant_enrollable(me),
    'roles',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'readyKey',ready_key,
      'allowed',assistants_allowed) order by ready_key,name) from weft.roles where owner),'[]'),
    'connections',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'person',c.person,
      'label',c.label,'origin',c.callback_origin,'level',c.level,'lastUse',h.day) order by c.consented_at desc)
      from weft.assistant_connections c left join weft.assistant_connection_use h on h.connection=c.id
      where (owner or c.person=me) and c.state='live' and weft.assistant_usable(c.id)),'[]'));
end $$;

create function weft.assistant_policy(p_role uuid,p_enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
begin
  perform weft.lock_team(weft.require_company());
  if not weft.assistant_owner(me) then raise insufficient_privilege; end if;
  if p_role is null then
    update weft.companies set assistants_enabled=p_enabled where id=weft.require_company();
  else
    update weft.roles set assistants_allowed=p_enabled where id=p_role;
  end if;
  if not found then raise insufficient_privilege; end if;
  perform weft.require_open_session();
end $$;

create function weft.assistant_disconnect(p_connection uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
begin
  perform weft.lock_team(weft.require_company());
  if not exists(select from weft.assistant_connections where id=p_connection
    and (person=me or weft.assistant_owner(me))) then raise insufficient_privilege; end if;
  perform weft.revoke_assistant(p_connection);
  perform weft.require_open_session();
end $$;

create function weft.assistant_language(p_locale text) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := weft.require_web_credential();
begin
  perform weft.lock_team(weft.require_company());
  update weft.assistant_connections set ui_locale=p_locale where person=me and state in ('pending','live');
  perform weft.require_open_session();
end $$;

revoke all on function weft.oauth_continue(bytea,uuid,text,text,bytea,text,text,timestamptz),
  weft.oauth_review(bytea),weft.oauth_consent_lock(bytea,uuid),
  weft.oauth_consent_issue(bytea,uuid,text,bigint,bytea,bytea,text),
  weft.assistant_settings(),weft.assistant_policy(uuid,boolean),weft.assistant_disconnect(uuid),
  weft.assistant_language(text) from public;
grant execute on function weft.oauth_continue(bytea,uuid,text,text,bytea,text,text,timestamptz),
  weft.oauth_review(bytea),weft.oauth_consent_lock(bytea,uuid),
  weft.oauth_consent_issue(bytea,uuid,text,bigint,bytea,bytea,text),
  weft.assistant_settings(),weft.assistant_policy(uuid,boolean),weft.assistant_disconnect(uuid),
  weft.assistant_language(text) to weft_business;

alter function weft.sweep_assistants() rename to sweep_grants;
revoke all on function weft.sweep_grants() from weft_jobs;
create function weft.sweep_assistants() returns integer
language plpgsql security definer set search_path = '' as $$
begin
  delete from weft.oauth_requests where id in (select id from weft.oauth_requests
    where expires<=clock_timestamp() order by expires limit 1000 for update skip locked);
  return weft.sweep_grants();
end $$;
revoke all on function weft.sweep_assistants() from public;
grant execute on function weft.sweep_assistants() to weft_jobs;

-- Notify the person only when the app actually exchanges the code.
alter table weft.push_queue alter column confirmation drop not null,
  add column connected uuid,
  add foreign key(company_id,connected) references weft.assistant_connections(company_id,id) on delete cascade,
  add unique(company_id,connected,device),
  add check(num_nonnulls(confirmation,connected)=1);
alter table weft.notifications drop constraint notifications_kind,
  add constraint notifications_kind check(kind in ('task_assigned','assistant_confirmation' ,'assistant_reuse','assistant_connected'));
alter function weft.notification_visible(uuid,weft.notifications) rename to security_notification_visible;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path = '' as $$
  select case when p_notification.kind in ('assistant_reuse','assistant_connected') then p_notification.recipient=p_person
    else weft.security_notification_visible(p_person,p_notification) end
$$;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;
alter function weft.notification_view(uuid,weft.notifications) rename to security_notification_view;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path = '' as $$
  select case when p_notification.kind in ('assistant_reuse','assistant_connected') then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
      'createdAt',p_notification.created_at,'read',p_notification.read_at is not null)
    || case when p_notification.kind='assistant_connected' then
      (select jsonb_build_object('app',c.label,'origin',c.callback_origin)
         from weft.assistant_connections c where c.id=p_notification.connection and c.person=p_person)
      else '{}'::jsonb end
    else weft.security_notification_view(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;


create function weft.announce_connection() returns trigger
language plpgsql set search_path = '' as $$
declare notice uuid := gen_random_uuid();
  effect uuid;
begin
  perform weft.notification_person_lock(new.company_id,new.person);
  insert into weft.notifications(company_id,id,recipient,kind,subject_id,connection,in_bell,emailed)
    values(new.company_id,notice,new.person,'assistant_connected',new.id,new.id,true,true);
  effect := weft.append_effect('mail.connection.'||notice,
    '{"kind":"mail","template":"assistant_connected"}'::jsonb);
  insert into weft.notification_emails(company_id,id,notification) values(new.company_id,effect,notice);
  insert into weft.push_queue(company_id,connected,device)
    select new.company_id,new.id,d.id from weft.push_devices d join weft_auth.sessions s on s.id=d.session_id
    where d.person=new.person and s.expires_at>clock_timestamp() order by d.id
    limit greatest(0,1000-(select count(*) from weft.push_queue)) for key share of d;
  delete from weft.notifications where id in (select n.id from weft.notifications n
    where n.recipient=new.person order by n.created_at desc,n.id desc
    offset (weft.notification_limits()->>'stored')::int);
  return new;
end $$;
revoke all on function weft.announce_connection() from public;
create trigger announce_connection after update of state on weft.assistant_connections
  for each row when (old.state='pending' and new.state='live') execute function weft.announce_connection();

create or replace function weft.confirmation_mail_target(p_effect uuid,p_owner text,p_claim_token uuid)
returns table(address text,locale text,confirmation uuid)
language plpgsql security definer set search_path = '' set lock_timeout='2s' as $$
begin
  perform pg_advisory_xact_lock_shared(hashtextextended('weft.team:'||weft.require_company()::text,0));
  return query
    select u.email::text,coalesce(c.ui_locale,(select d.locale from weft.push_devices d where d.person=c.person order by d.created_at desc limit 1),pref.locale,'en'),r.id
    from weft.external_effects e
    join weft.notification_emails m on m.id=e.id
    join weft.notifications n on n.id=m.notification
    join weft.assistant_confirmations r on r.id=n.subject_id and r.connection=n.connection
    join weft.assistant_connections c on c.id=r.connection and c.person=n.recipient
    join weft_auth.users u on u.id=c.person and u.deactivated_at is null
    left join weft.notification_preferences pref on pref.person=u.id and pref.kind='task_assigned'
    where e.id=p_effect and e.state='sending' and e.lease_owner=p_owner and e.claim_token=p_claim_token
      and e.lease_expires_at>clock_timestamp()
      and e.payload='{"kind":"mail","template":"assistant_confirmation"}'::jsonb
      and n.kind='assistant_confirmation' and n.emailed and weft.assistant_usable(c.id)
      and r.state='pending' and r.expires_at>clock_timestamp()
    for share of r,u,n,m;
end $$;

create function weft.connection_mail_target(p_effect uuid,p_owner text,p_claim_token uuid)
returns table(address text,locale text,connection uuid,app text,origin text)
language plpgsql security definer set search_path = '' set lock_timeout='2s' as $$
begin
  perform pg_advisory_xact_lock_shared(hashtextextended('weft.team:'||weft.require_company()::text,0));
  return query
    select u.email::text,coalesce(c.ui_locale,(select d.locale from weft.push_devices d where d.person=c.person order by d.created_at desc limit 1),pref.locale,'en'),c.id,c.label,c.callback_origin
    from weft.external_effects e
    join weft.notification_emails m on m.id=e.id
    join weft.notifications n on n.id=m.notification
    join weft.assistant_connections c on c.id=n.connection and c.person=n.recipient
    join weft_auth.users u on u.id=c.person and u.deactivated_at is null
    left join weft.notification_preferences pref on pref.person=u.id and pref.kind='task_assigned'
    where e.id=p_effect and e.state='sending' and e.lease_owner=p_owner and e.claim_token=p_claim_token
      and e.lease_expires_at>clock_timestamp()
      and e.payload='{"kind":"mail","template":"assistant_connected"}'::jsonb
      and n.kind='assistant_connected' and n.emailed and weft.assistant_usable(c.id)
      and n.subject_id=c.id
    for share of u,n,m;
end $$;

create or replace function weft.claim_push() returns table(token uuid,host text)
language plpgsql security definer set search_path = '' as $$
begin
  delete from weft.push_queue where id in (
    select q.id from weft.push_queue q left join weft.assistant_confirmations r on r.id=q.confirmation
    where q.available<=clock_timestamp() and
      (q.attempts>=2 or q.queued<=clock_timestamp()-interval '15 minutes' or r.state<>'pending' or r.expires_at<=clock_timestamp())
    limit 20 for update of q skip locked);
  return query
    with candidate as (
      select q.id,split_part(d.endpoint,'/',3) as destination
      from weft.push_queue q join weft.push_devices d on d.id=q.device
      left join weft.assistant_confirmations r on r.id=q.confirmation
      where q.available<=clock_timestamp() and q.attempts<2
        and q.queued>clock_timestamp()-interval '15 minutes'
        and (q.connected is not null or (r.state='pending' and r.expires_at>clock_timestamp()))
      order by q.queued,q.id limit 1 for update of q skip locked
    )
    update weft.push_queue q set claim=gen_random_uuid(),attempts=q.attempts+1,
      available=clock_timestamp()+interval '15 seconds'
    from candidate where q.id=candidate.id returning q.claim,candidate.destination;
end $$;

create function weft.connection_push_target(p_token uuid)
returns table(endpoint text,p256dh text,auth text,locale text,connection uuid,ttl integer,app text,origin text)
language plpgsql security definer set search_path = '' set lock_timeout='1s' as $$
begin
  return query
    select d.endpoint,d.p256dh,d.auth,d.locale,c.id,
      greatest(0,floor(extract(epoch from q.queued+interval '15 minutes'-clock_timestamp()))::int),c.label,c.callback_origin
    from weft.push_queue q join weft.push_devices d on d.id=q.device
    join weft.assistant_connections c on c.id=q.connected and c.person=d.person
    join weft_auth.sessions s on s.id=d.session_id and s.user_id=d.person
    join weft_auth.users u on u.id=d.person and u.credential_version=s.credential_version
    where q.claim=p_token and q.available>clock_timestamp() and s.expires_at>clock_timestamp()
      and u.deactivated_at is null and weft.assistant_usable(c.id)
      and q.queued>clock_timestamp()-interval '15 minutes'
    for share of s,u,d,q;
end $$;

revoke all on function weft.connection_mail_target(uuid,text,uuid),weft.connection_push_target(uuid) from public;
grant execute on function weft.connection_mail_target(uuid,text,uuid),weft.connection_push_target(uuid) to weft_jobs;
