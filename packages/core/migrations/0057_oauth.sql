-- SPDX-License-Identifier: AGPL-3.0-only
-- Only the browser issuer may create a pending connection and its grant.
-- No login role has INSERT on either table or an issuance function here.
alter table weft.assistant_connections
  drop constraint assistant_connections_state_check,
  drop constraint assistant_connections_check1,
  add check (state in ('pending','live','revoked','expired')),
  add check ((state in ('revoked','expired')) = (revoked_at is not null)),
  add check (state <> 'pending' or kind='access');

create table weft.oauth_clients (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 1 and 200 and name !~ '[[:cntrl:]]'),
  redirects text[] not null check (cardinality(redirects) between 1 and 10),
  source bytea check (octet_length(source)=32),
  created_at timestamptz not null default clock_timestamp(),
  last_consent timestamptz,
  unique(company_id,id)
);

-- A grant is also the consumed request marker. Its minimum lifetime extends
-- ten minutes from approval, beyond the initiating cookie's absolute deadline.
create table weft.oauth_grants (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  rid bytea not null check(octet_length(rid)=12),
  client uuid not null,
  connection uuid not null unique,
  resource text not null check(resource ~ '^https://[^/?#]+/mcp$'),
  redirect_uri text not null check(octet_length(redirect_uri) between 1 and 2048),
  challenge bytea not null check(octet_length(challenge)=32),
  code_hash bytea not null unique check(octet_length(code_hash)=32),
  requested text not null check(requested in ('read','write')),
  granted text not null check(granted='read' or granted=requested),
  issued_at timestamptz not null default clock_timestamp(),
  redeemed_at timestamptz,
  unique(company_id,id), unique(company_id,rid),
  foreign key(company_id,client) references weft.oauth_clients(company_id,id),
  foreign key(company_id,connection) references weft.assistant_connections(company_id,id) on delete cascade
);
create index oauth_grant_client on weft.oauth_grants(company_id,client);

-- Retain spent digests until the family ends, separately from bearer proofs.
create table weft.oauth_refresh (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null,
  token_hash bytea not null unique check(octet_length(token_hash)=32),
  spent boolean not null default false,
  unique(company_id,id),
  foreign key(company_id,grant_id) references weft.oauth_grants(company_id,id) on delete cascade
);
create index oauth_family on weft.oauth_refresh(company_id,grant_id);
create unique index oauth_current on weft.oauth_refresh(grant_id) where not spent;

do $$
declare t text;
begin
  foreach t in array array['oauth_clients','oauth_grants','oauth_refresh'] loop
    execute format('alter table weft.%I enable row level security',t);
    execute format('alter table weft.%I force row level security',t);
    execute format('create policy tenant on weft.%I using (company_id=weft.current_company_id())',t);
  end loop;
end $$;

create function weft.oauth_guard_grant() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op='INSERT' then
    -- The browser checks canonical URL syntax. Pin its chosen callback to
    -- this registration again, allowing a different ephemeral loopback port.
    if not exists(
      select from weft.oauth_clients c cross join lateral unnest(c.redirects) u
      where c.id=new.client and c.company_id=new.company_id
        and (c.last_consent is not null or c.created_at+interval '1 hour'>clock_timestamp())
        and (u=new.redirect_uri or
          regexp_replace(u,'^(https?://(127[.]0[.]0[.]1|\[::1\])):[0-9]+/','\1/') =
          regexp_replace(new.redirect_uri,'^(https?://(127[.]0[.]0[.]1|\[::1\])):[0-9]+/','\1/'))
    ) then raise exception 'unregistered callback'; end if;
    if not exists(select from weft.assistant_connections c where c.id=new.connection
        and c.company_id=new.company_id and c.state='pending' and c.level=new.granted)
      or new.redeemed_at is not null then
      raise exception 'invalid pending grant';
    end if;
    update weft.oauth_clients set last_consent=new.issued_at
      where company_id=new.company_id and id=new.client;
    return new;
  elsif tg_op='UPDATE' and old.redeemed_at is null and new.redeemed_at is not null
      and to_jsonb(old)-'redeemed_at'=to_jsonb(new)-'redeemed_at' then
    return new;
  elsif tg_op='DELETE' and old.issued_at+interval '10 minutes'<=clock_timestamp()
      and not exists(select from weft.assistant_connections where id=old.connection and state='live') then
    return old;
  end if;
  raise exception 'immutable grant';
end $$;
revoke all on function weft.oauth_guard_grant() from public;
create trigger guard_grant before insert or update or delete on weft.oauth_grants
  for each row execute function weft.oauth_guard_grant();

-- The instance hosts a single company. Count accepted registrations in a
-- rolling window under a separate lock so anonymous traffic never locks the team.
create function weft.oauth_register(p_name text,p_redirects text[],p_source bytea) returns uuid
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  result uuid;
  cutoff timestamptz;
begin
  if p_source is null or octet_length(p_source)<>32 or array_ndims(p_redirects) is distinct from 1 or exists (
    select from unnest(p_redirects) u where u is null or octet_length(u)>2048 or
      u !~ '^(https://[^/@#[:space:]]+|http://(127[.]0[.]0[.]1|\[::1\])(:[0-9]+)?)/[^#[:space:]]*$'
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

-- Refresh may narrow an access token without changing the consent ceiling.
alter table weft.assistant_tokens add column read_only boolean not null default false;
create or replace function weft.bind_assistant(p_token text) returns uuid
  language plpgsql volatile security definer set search_path = '' as $$
declare
  holder uuid := weft.prove_assistant(p_token);
begin
  if exists (select from weft.session_proofs p where p.xact = pg_current_xact_id()) then
    return holder;
  end if;
  delete from weft.session_proofs p where p.id in (
    select x.id from weft.session_proofs x where x.xact < pg_snapshot_xmin(pg_current_snapshot())
    limit 100 for update skip locked
  );
  insert into weft.session_proofs(company_id,xact,person,credential,connection,level,token_id)
    select c.company_id,pg_current_xact_id(),holder,'assistant',c.id,case when t.read_only then 'read' else c.level end,t.id
      from weft.assistant_tokens t join weft.assistant_connections c
        on c.company_id = t.company_id and c.id = t.connection
     where t.token_hash = sha256(convert_to(p_token,'UTF8')) and c.person = holder
       and t.company_id = weft.require_company() and t.audience = 'mcp'
       and t.expires_at > clock_timestamp() and weft.assistant_usable(c.id);
  if not found then raise exception 'invalid credential' using errcode = '42501'; end if;
  return holder;
end $$;

create or replace function weft.check_assistant(p weft.session_proofs) returns void
  language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (
    select from weft.assistant_connections c
     where c.id = p.connection and c.person = p.person
       and c.company_id = p.company_id and weft.assistant_usable(c.id)
       and ((p.credential = 'assistant' and exists (
         select from weft.assistant_tokens t where t.id = p.token_id and t.connection = c.id
           and p.level=case when t.read_only then 'read' else c.level end
           and t.audience = 'mcp' and t.expires_at > clock_timestamp()))
         or (p.credential = 'assistant_confirmed' and c.level=p.level and exists (
           select from weft.assistant_confirmations a where a.id = p.confirmation
             and a.connection = c.id and a.decided_session = p.session_id and a.level=p.level and (
               (a.state='approved' and a.approved_until>clock_timestamp()) or
               (a.state='bound' and a.bound_until>clock_timestamp())))))
  ) then raise exception 'invalid credential' using errcode = '42501'; end if;
end $$;

create or replace function weft.revoke_assistant(p_id uuid) returns void
  language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
begin
  perform weft.lock_team(company);
  update weft.assistant_connections set state = case
    when kind='access' and (consented_at+interval '2160 hours'<=clock_timestamp() or
      greatest(consented_at,(select day from weft.assistant_connection_use where connection=p_id))
        +interval '720 hours'<=clock_timestamp()) then 'expired' else 'revoked' end, revoked_at = clock_timestamp()
    where company_id = company and id = p_id and state in ('pending','live');
  if not found then return; end if;
  update weft.assistant_confirmations set state = 'expired'
    where company_id = company and connection = p_id and state in ('pending','approved');
  delete from weft.assistant_tokens where company_id = company and connection = p_id;
  delete from weft.oauth_refresh where grant_id in
    (select id from weft.oauth_grants where connection=p_id);
  update weft.oauth_clients set last_consent=clock_timestamp()
    where id in (select client from weft.oauth_grants where connection=p_id);
  perform weft.write_action_fact(gen_random_uuid(),'succeeded','system','policy','cli',
    'core.assistant.revoked',1,'assistant_connection',p_id,null);
end $$;
revoke all on function weft.revoke_assistant(uuid) from public;

create or replace function weft.revoke_ineligible(p_person uuid, p_force boolean) returns void
  language plpgsql security definer set search_path = '' as $$
declare c uuid;
begin
  perform weft.lock_team(weft.require_company());
  for c in select id from weft.assistant_connections
    where state in ('pending','live') and (p_person is null or person = p_person)
      and (p_force or not weft.assistant_enrollable(person)) order by id
  loop
    perform weft.revoke_assistant(c);
  end loop;
end $$;

-- Report verified reuse to the affected account. A failed proof never gets here.
alter table weft.notifications drop constraint notifications_kind,
  add constraint notifications_kind check(kind in ('task_assigned','assistant_confirmation','assistant_reuse'));
alter function weft.notification_visible(uuid,weft.notifications) rename to prior_notification_visible;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path = '' as $$
  select case when p_notification.kind='assistant_reuse' then p_notification.recipient=p_person
    else weft.prior_notification_visible(p_person,p_notification) end
$$;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;
alter function weft.notification_view(uuid,weft.notifications) rename to prior_notification_view;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path = '' as $$
  select case when p_notification.kind='assistant_reuse' then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
      'createdAt',p_notification.created_at,'read',p_notification.read_at is not null)
    else weft.prior_notification_view(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;

create function weft.oauth_reuse(c weft.assistant_connections) returns void
language plpgsql set search_path = '' as $$
begin
  perform weft.revoke_assistant(c.id);
  perform weft.notification_person_lock(c.company_id,c.person);
  insert into weft.notifications(company_id,id,recipient,kind,subject_id,connection,in_bell,emailed)
    values(c.company_id,gen_random_uuid(),c.person,'assistant_reuse',c.id,c.id,true,false);
  delete from weft.notifications where id in (select n.id from weft.notifications n
    where n.recipient=c.person order by n.created_at desc,n.id desc
    offset (weft.notification_limits()->>'stored')::int);
end $$;
revoke all on function weft.oauth_reuse(weft.assistant_connections) from public;

create function weft.oauth_mint(c weft.assistant_connections,g uuid,p_level text,p_access bytea,p_next bytea)
returns jsonb language plpgsql set search_path = '' as $$
declare deadline timestamptz := least(clock_timestamp()+interval '1 hour',
  c.consented_at+interval '2160 hours',c.expires_at);
begin
  insert into weft.assistant_tokens(company_id,connection,token_hash,audience,expires_at,read_only)
    values(c.company_id,c.id,p_access,'mcp',deadline,p_level='read');
  insert into weft.oauth_refresh(company_id,grant_id,token_hash) values(c.company_id,g,p_next);
  return jsonb_build_object('level',p_level,'expires_in',
    greatest(0,round(extract(epoch from deadline-clock_timestamp()))));
end $$;
revoke all on function weft.oauth_mint(weft.assistant_connections,uuid,text,bytea,bytea) from public;

create function weft.oauth_redeem(p_client uuid,p_code bytea,p_verifier text,p_resource text,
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
    or g.challenge<>sha256(convert_to(p_verifier,'UTF8'))
    or g.issued_at+interval '10 minutes'<=clock_timestamp() then return null; end if;
  if g.redeemed_at is not null then
    if c.state='live' then perform weft.oauth_reuse(c); end if;
    return null;
  end if;
  if c.state<>'pending' or c.level<>g.granted or c.expires_at<=clock_timestamp()
    or c.consented_at+interval '10 minutes'<=clock_timestamp()
    or not weft.assistant_enrollable(c.person) or not exists(
      select from weft_auth.users u join weft_auth.two_factors f on f.user_id=u.id
       where u.id=c.person and u.credential_version=c.credential_version and f.assistant_generation=c.generation)
    then return null; end if;
  update weft.assistant_connections set state='live' where id=c.id;
  update weft.oauth_grants set redeemed_at=clock_timestamp() where id=g.id;
  return weft.oauth_mint(c,g.id,g.granted,p_access,p_next);
end $$;

create function weft.oauth_rotate(p_client uuid,p_token bytea,p_resource text,p_level text,
  p_access bytea,p_next bytea) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  g weft.oauth_grants;
  c weft.assistant_connections;
  used boolean;
begin
  select a.* into g from weft.oauth_refresh r join weft.oauth_grants a on a.id=r.grant_id
    where r.token_hash=p_token and a.client=p_client;
  if not found or p_resource is distinct from g.resource then return null; end if;
  perform weft.lock_team(company);
  select * into c from weft.assistant_connections where id=g.connection for update;
  select spent into used from weft.oauth_refresh where grant_id=g.id and token_hash=p_token for update;
  if not found or c.level<>g.granted or not weft.assistant_usable(c.id) then return null; end if;
  if p_level is not null and p_level not in ('read',g.granted) then
    return jsonb_build_object('error','invalid_scope');
  end if;
  if used then
    perform weft.oauth_reuse(c);
    return null;
  end if;
  update weft.oauth_refresh set spent=true where token_hash=p_token;
  return weft.oauth_mint(c,g.id,coalesce(p_level,g.granted),p_access,p_next);
end $$;

create function weft.oauth_revoke(p_client uuid,p_token bytea) returns void
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  target uuid;
begin
  select connection into target from (
    select g.connection from weft.oauth_grants g join weft.oauth_refresh r on r.grant_id=g.id
      where g.client=p_client and r.token_hash=p_token and not r.spent
    union all
    select g.connection from weft.oauth_grants g join weft.assistant_tokens t on t.connection=g.connection
      where g.client=p_client and t.token_hash=p_token and t.expires_at>clock_timestamp()
  ) valid;
  if not found then return; end if;
  perform weft.lock_team(company);
  perform from weft.assistant_connections where id=target and state='live' for update;
  if found and (exists(select from weft.oauth_refresh r join weft.oauth_grants g on g.id=r.grant_id
     where g.connection=target and r.token_hash=p_token and not r.spent)
    or exists(select from weft.assistant_tokens where connection=target and token_hash=p_token
      and expires_at>clock_timestamp())) then
    perform weft.revoke_assistant(target);
  end if;
end $$;
revoke all on function weft.oauth_register(text,text[],bytea),
  weft.oauth_redeem(uuid,bytea,text,text,text,bytea,bytea),
  weft.oauth_rotate(uuid,bytea,text,text,bytea,bytea),weft.oauth_revoke(uuid,bytea) from public;
grant execute on function weft.oauth_register(text,text[],bytea),
  weft.oauth_redeem(uuid,bytea,text,text,text,bytea,bytea),
  weft.oauth_rotate(uuid,bytea,text,text,bytea,bytea),weft.oauth_revoke(uuid,bytea) to weft_runtime;

alter function weft.sweep_assistants() rename to sweep_reviews;
revoke all on function weft.sweep_reviews() from weft_jobs;
create function weft.sweep_assistants() returns integer
language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
  target uuid;
  n integer;
begin
  if exists(select from weft.oauth_grants g join weft.assistant_connections c on c.id=g.connection
    where c.state<>'live' and g.issued_at<=clock_timestamp()-interval '10 minutes') then
    perform weft.lock_team(company);
    for target in select c.id from weft.oauth_grants g join weft.assistant_connections c on c.id=g.connection
      where c.state<>'live' and g.issued_at<=clock_timestamp()-interval '10 minutes'
      order by c.id limit 100 for update of c
    loop
      delete from weft.oauth_grants where connection=target;
      delete from weft.assistant_connections where id=target and state='pending';
    end loop;
  end if;
  n := weft.sweep_reviews();
  update weft.oauth_clients set source=null where source is not null and created_at<=clock_timestamp()-interval '1 hour';
  delete from weft.oauth_clients c where
    ((last_consent is null and created_at<=clock_timestamp()-interval '1 hour')
      or last_consent<=clock_timestamp()-interval '720 hours')
    and not exists(select from weft.oauth_grants where client=c.id);
  delete from weft.assistant_tokens where expires_at<=clock_timestamp() and id in (
    select id from weft.assistant_tokens where expires_at<=clock_timestamp() limit 500 for update skip locked);
  return n;
end $$;
revoke all on function weft.sweep_assistants() from public;
grant execute on function weft.sweep_assistants() to weft_jobs;
