-- SPDX-License-Identifier: AGPL-3.0-only
-- Deliberately outlives both principals until the executor confirms erasure.
create table weft.ai_accounts (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  person uuid not null,
  provider text not null check(length(provider) between 1 and 64),
  key_id text not null check(key_id ~ '^[0-9a-f]{32}$'),
  directory text not null check(directory ~ '^[0-9a-f]{64}$'),
  retry_at timestamptz,
  primary key(company_id,id),
  unique(company_id,directory)
);
create unique index ai_active_account on weft.ai_accounts(company_id,person,provider) where retry_at is null;
alter table weft.ai_accounts enable row level security;
alter table weft.ai_accounts force row level security;
create policy ai_company on weft.ai_accounts using (company_id=weft.current_company_id());

create function weft.ai_account(p_provider text,p_key text,p_new text,p_disconnect boolean)
returns text language plpgsql security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); viewer uuid; result text;
begin
  perform weft.lock_team(tenant);
  viewer := weft.require_web_credential();
  update weft.ai_accounts set retry_at=clock_timestamp()
    where company_id=tenant and person=viewer and provider=p_provider
      and retry_at is null and key_id<>p_key;
  select directory into result from weft.ai_accounts
    where company_id=tenant and person=viewer and provider=p_provider and retry_at is null;
  if p_disconnect then
    update weft.ai_accounts set retry_at=clock_timestamp()
      where company_id=tenant and directory=result;
  elsif p_new is not null and result is null then
    insert into weft.ai_accounts(company_id,person,provider,key_id,directory)
      values(tenant,viewer,p_provider,p_key,p_new) returning directory into result;
  end if;
  return result;
end $$;

create function weft.ai_revoke_accounts() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_table_schema='weft_auth' then
    update weft.ai_accounts set retry_at=clock_timestamp()
      where person=old.id and retry_at is null;
  else
    update weft.ai_accounts set retry_at=clock_timestamp()
      where company_id=old.id and retry_at is null;
  end if;
  return old;
end $$;
create trigger ai_deactivate after update of deactivated_at on weft_auth.users
  for each row when (new.deactivated_at is not null) execute function weft.ai_revoke_accounts();
create trigger ai_remove after delete on weft_auth.users for each row execute function weft.ai_revoke_accounts();
create trigger ai_cancel after delete on weft.companies for each row execute function weft.ai_revoke_accounts();

create function weft.ai_cleanup(p_key text,p_done uuid)
returns table(id uuid,provider text,directory text)
language plpgsql security definer set search_path='' as $$
declare tenant uuid := weft.require_company();
begin
  if p_done is not null then
    delete from weft.ai_accounts a where a.company_id=tenant and a.id=p_done and a.retry_at is not null;
    return;
  end if;
  return query
    with due as (
      select a.id from weft.ai_accounts a where a.company_id=tenant and
        (a.retry_at<=clock_timestamp() or (a.retry_at is null and
         (a.key_id<>p_key or not exists(select from weft_auth.users u where u.id=a.person and u.deactivated_at is null)
           or not exists(select from weft.companies c where c.id=tenant))))
      order by a.retry_at nulls first,a.id limit 8 for update skip locked
    )
    update weft.ai_accounts a set retry_at=clock_timestamp()+interval '1 minute'
      from due where a.company_id=tenant and a.id=due.id returning a.id,a.provider,a.directory;
end $$;
revoke all on function weft.ai_account(text,text,text,boolean),weft.ai_revoke_accounts(),weft.ai_cleanup(text,uuid) from public;
grant execute on function weft.ai_account(text,text,text,boolean) to weft_business;
grant execute on function weft.ai_cleanup(text,uuid) to weft_jobs;
