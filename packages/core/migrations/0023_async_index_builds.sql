-- SPDX-License-Identifier: AGPL-3.0-only
-- Store a build's keys separately until concurrent DDL has completed and the
-- worker can activate that generation. Never index the live values directly.
create schema weft_index;
revoke all on schema weft_index from public;
grant usage, create on schema weft_index to weft_indexer;
grant usage on schema weft to weft_indexer;

create table weft_index.keys (
  company_id uuid not null,
  build_id uuid not null,
  contact_id uuid not null,
  key bytea not null,
  live boolean not null,
  primary key (company_id,build_id,contact_id)
);
alter table weft_index.keys enable row level security;
alter table weft_index.keys force row level security;
-- Only the isolated DDL owner sees the whole projection. The I/O role's
-- policy follows the company of the transaction.
create policy projection_ddl on weft_index.keys to weft_indexer using (true);
create policy projection_company on weft_index.keys to weft_index_io
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());
alter table weft_index.keys owner to weft_indexer;

-- Keep both reads and writes to the DDL-owned table in functions whose owner
-- cannot reach business tables. The indexer cannot change these functions or
-- choose SECURITY INVOKER, which would expose the caller's privileges.
create schema weft_index_io;
revoke all on schema weft_index_io from public;
grant usage,create on schema weft_index_io to weft_index_io;
grant usage on schema weft_index to weft_index_io;
grant usage on schema weft to weft_index_io;
grant execute on function weft.current_company_id() to weft_index_io;

set local role weft_indexer;
grant select,insert,update,delete on weft_index.keys to weft_index_io;
reset role;

set local role weft_index_io;
create function weft_index_io.put(
  p_company uuid,p_build uuid,p_contacts uuid[],p_keys bytea[],p_live boolean[]
) returns void language sql volatile security definer set search_path = ''
  as $$
    insert into weft_index.keys (company_id,build_id,contact_id,key,live)
      select p_company,p_build,v.id,v.key,v.live from unnest(p_contacts,p_keys,p_live) v(id,key,live)
      on conflict (company_id,build_id,contact_id) do update set key = excluded.key,live = excluded.live
  $$;

-- A null contact is the worker's bounded generation cleanup. True means
-- there are no keys left to clean. Ordinary edits remove one contact's key.
create function weft_index_io.remove(p_company uuid,p_build uuid,p_contact uuid,p_limit integer)
  returns boolean language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    if p_contact is not null then
      delete from weft_index.keys k where k.company_id = p_company and k.build_id = p_build
        and k.contact_id = p_contact;
      return true;
    end if;
    delete from weft_index.keys k where k.company_id = p_company and k.build_id = p_build
      and k.contact_id in (select v.contact_id from weft_index.keys v
        where v.company_id = p_company and v.build_id = p_build order by v.contact_id limit p_limit);
    return not exists (select from weft_index.keys k
      where k.company_id = p_company and k.build_id = p_build);
  end
  $$;

create function weft_index_io.mark_live(p_company uuid,p_builds uuid[],p_contact uuid,p_live boolean)
  returns void language sql volatile security definer set search_path = ''
  as $$
    update weft_index.keys k set live = p_live
      where k.company_id = p_company and k.build_id = any(p_builds) and k.contact_id = p_contact
  $$;

create function weft_index_io.find(p_company uuid,p_build uuid,p_key bytea,p_limit integer)
  returns setof uuid language plpgsql stable security definer rows 50 set search_path = ''
  as $$
  begin
    -- PostgreSQL needs the internal build id as a literal to use the partial
    -- index. The tenant, salted key and limit stay bound.
    return query execute format(
      'select k.contact_id from weft_index.keys k
        where k.company_id = $1 and k.build_id = %L::uuid and k.key = $2 and k.live
        order by k.contact_id limit $3',p_build
    ) using p_company,p_key,p_limit;
  end
  $$;

revoke all on function weft_index_io.put(uuid,uuid,uuid[],bytea[],boolean[]),
  weft_index_io.remove(uuid,uuid,uuid,integer),weft_index_io.mark_live(uuid,uuid[],uuid,boolean),
  weft_index_io.find(uuid,uuid,bytea,integer) from public;
grant execute on function weft_index_io.put(uuid,uuid,uuid[],bytea[],boolean[]),
  weft_index_io.remove(uuid,uuid,uuid,integer),weft_index_io.mark_live(uuid,uuid[],uuid,boolean),
  weft_index_io.find(uuid,uuid,bytea,integer) to weft_migrator;
reset role;
revoke create on schema weft_index_io from weft_index_io;

create table weft.index_builds (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default gen_random_uuid(),
  field_id uuid not null,
  version_id uuid not null,
  job_id uuid not null unique,
  unique (company_id,id),
  salt uuid not null default gen_random_uuid(),
  mode text not null check (mode in ('search','unique')),
  state text not null default 'queued'
    check (state in ('queued','building','ready','failed','superseded','retired')),
  reason text check (reason in ('duplicates','worker','values_changed','version_changed')),
  dirty boolean not null default false,
  cleaned boolean not null default false,
  foreign key (company_id,field_id) references weft.contact_custom_fields (company_id,id),
  foreign key (company_id,version_id) references weft.record_type_versions (company_id,id),
  foreign key (company_id,job_id) references weft.jobs (company_id,id)
);
alter table weft.index_builds enable row level security;
alter table weft.index_builds force row level security;
create policy index_builds_company on weft.index_builds
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());
create index index_builds_field on weft.index_builds (company_id,field_id);
create index index_builds_cleanup on weft.index_builds (company_id,id)
  where state in ('failed','superseded','retired') and not cleaned;
create unique index index_builds_one_pending on weft.index_builds (company_id,field_id)
  where state in ('queued','building');
create unique index index_builds_one_active on weft.index_builds (company_id,field_id)
  where state = 'ready';

create function weft.contact_index_limits() returns jsonb
  language sql immutable set search_path = ''
  as $$ select '{"fields":8,"inFlight":2,"results":50,"cleanupBatch":1000}'::jsonb $$;

create function weft.contact_index_tip() returns uuid
  language sql stable set search_path = ''
  as $$
    select weft.record_version_tip(t.id) from weft.record_types t
     where t.company_id = weft.current_company_id() and t.contact_custom
  $$;

-- With null record, site and assignee the shared access path can only grant
-- company-wide reads. Registry write-only fields are omitted here as elsewhere.
create function weft.contact_index_wide_read(p_viewer uuid,p_field text) returns boolean
  language sql stable set search_path = ''
  as $$
    select weft.contact_custom_read_fields(weft.visible_fields(p_viewer,'contact',null,null,null))
      @> array['name',p_field]
  $$;

create function weft.contact_index_key(p_salt uuid,p_value jsonb) returns bytea
  language sql immutable strict set search_path = ''
  as $$ select sha256(uuid_send(p_salt) || convert_to(p_value #>> '{}','UTF8')) $$;

insert into weft_meta.actions
  (action_id,action_version,target_kind,allow_system,keep_days,grant_resource,grant_operation,grant_fields,changes_team)
values ('core.contact_custom_type.index_requested',1,'contact_custom_type','{}',null,
        'contact_custom_type','update','{schema}',true);

create function weft.contact_index_request(p_call uuid,p_target uuid,p_input jsonb) returns void
  language plpgsql volatile set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    item weft.contact_custom_fields%rowtype;
    field uuid := weft.record_contract_uuid(p_input->'fieldId');
    requested_mode text := p_input->>'indexMode';
    tip uuid;
    job uuid;
    limits jsonb := weft.contact_index_limits();
  begin
    select f.* into item from weft.contact_custom_fields f
      where f.company_id = company and f.id = field;
    if item.id is null or p_target is distinct from company
       or not weft.contact_custom_manage(viewer,company)
       or not weft.contact_index_wide_read(viewer,item.grant_field)
       or requested_mode is null or requested_mode not in ('search','unique') then
      raise exception using errcode = '42501', message = 'contact index denied';
    end if;
    perform weft.team_effect(p_call,'core.contact_custom_type.index_requested','contact_custom_type',p_target);
    viewer := weft.require_full_person();
    tip := weft.contact_index_tip();
    if not weft.contact_custom_manage(viewer,company)
       or not weft.contact_index_wide_read(viewer,item.grant_field)
       or not exists (select from weft.record_type_versions v where v.id = tip
          and v.schema->'properties'->item.key->>'type' = 'string') then
      raise exception using errcode = '42501', message = 'contact index denied';
    end if;
    if exists (select from weft.index_builds b where b.company_id = company and b.field_id = field
         and (b.state in ('queued','building') or (b.state <> 'ready' and not b.cleaned)))
       or (select count(*) from weft.index_builds b where b.company_id = company
            and b.state in ('queued','building')) >= (limits->>'inFlight')::integer
       or ((select count(distinct b.field_id) from weft.index_builds b where b.company_id = company
             and (b.state = 'ready' or not b.cleaned)) >= (limits->>'fields')::integer
           and not exists (select from weft.index_builds b where b.company_id = company
             and b.field_id = field and b.state = 'ready')) then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
    with removed as (
      delete from weft.index_builds b where b.company_id = company and b.field_id = field and b.cleaned
      returning b.job_id
    ) delete from weft.jobs j using removed r where j.company_id = company and j.id = r.job_id;
    insert into weft.jobs (company_id,kind,payload,state)
      values (company,'core.index.build','{}','queued') returning id into job;
    insert into weft.index_builds (company_id,field_id,version_id,mode,job_id)
      values (company,field,tip,requested_mode,job);
  end
  $$;

-- Keep the S21 role grants and callable signatures intact during rollout.
alter function weft.contact_custom_publish(uuid,uuid,jsonb) rename to contact_custom_publish_s21;
revoke all on function weft.contact_custom_publish_s21(uuid,uuid,jsonb) from weft_business;
create function weft.contact_custom_publish(p_call uuid,p_target uuid,p_input jsonb) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    if p_input ? 'indexMode' then
      perform weft.contact_index_request(p_call,p_target,p_input);
    else
      perform weft.contact_custom_publish_s21(p_call,p_target,p_input);
    end if;
  end
  $$;

create function weft.contact_index_manageable(p_viewer uuid,p_schema jsonb) returns jsonb
  language sql stable set search_path = ''
  as $$
    select coalesce(jsonb_agg(jsonb_build_object(
      'id',f.id,'label',coalesce(p_schema->'properties'->f.key->>'title',f.key),
      'active',active.mode,'pending',latest.mode,'state',coalesce(latest.state,active.state),
      'reason',latest.reason
    ) order by f.key),'[]')
    from weft.contact_custom_fields f
    left join weft.index_builds active
      on active.company_id = f.company_id and active.field_id = f.id and active.state = 'ready'
    left join lateral (select b.mode,b.state,b.reason from weft.index_builds b
      where b.company_id = f.company_id and b.field_id = f.id
        and b.state not in ('ready','retired') limit 1) latest on true
    where f.company_id = weft.current_company_id()
      and p_schema->'properties'->f.key->>'type' = 'string'
      and weft.contact_index_wide_read(p_viewer,f.grant_field)
  $$;

create function weft.contact_index_search(p_field uuid,p_raw text,p_limit integer)
  returns table (contact_id uuid,contact_name text)
  language plpgsql stable set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    active weft.index_builds%rowtype;
    bucket text;
    wanted jsonb;
    row_limit integer := (weft.contact_index_limits()->>'results')::integer;
  begin
    if not weft.contact_custom_manage(viewer,company) then return; end if;
    select f.grant_field into bucket from weft.contact_custom_fields f
      where f.company_id = company and f.id = p_field
        and weft.contact_index_wide_read(viewer,f.grant_field);
    if not found or p_limit < 1 or p_limit > row_limit then return; end if;
    select b.* into active from weft.index_builds b
      where b.company_id = company and b.field_id = p_field and b.state = 'ready';
    if not found then return; end if;
    wanted := weft.record_contract_json(jsonb_build_object('value',p_raw),'value','dataBytes');
    if jsonb_typeof(wanted) <> 'string' then return; end if;
    return query
      select c.id,c.name
      from weft_index_io.find(company,active.id,weft.contact_index_key(active.salt,wanted),
        coalesce(p_limit,row_limit)) k(contact_id)
      join weft.contacts c on c.company_id = company and c.id = k.contact_id
      join weft.contact_custom_values v on v.company_id = c.company_id and v.contact_id = c.id
        and v.field_id = p_field
      where c.merged_into is null and v.data = wanted
        and weft.contact_custom_mask(viewer,c.id) @> array['name',bucket]
      order by c.id;
  end
  $$;

-- The native list keeps its signature, output order and SQL grants. The S22
-- caller requests a distinct exact-match query using the kind discriminator.
alter function weft.contacts_for(text,text,text,text,uuid,uuid,uuid,uuid,integer) rename to contacts_for_s21;
revoke all on function weft.contacts_for_s21(text,text,text,text,uuid,uuid,uuid,uuid,integer) from weft_business;
create function weft.contacts_for(
  p_search text,p_email text,p_kind text,p_source text,p_site uuid,p_assignee uuid,
  p_status uuid,p_after uuid,p_limit integer
) returns table (
  id uuid,kind text,name text,source text,site_id uuid,site_name text,assignee uuid,
  assignee_name text,email text,phone text,status_id uuid,created_at timestamptz,hidden text[]
)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if p_kind = 'custom_index' then
      if p_email is not null or p_source is not null or p_assignee is not null
         or p_status is not null or p_after is not null or p_site is null then return; end if;
      return query select s.contact_id,null::text,s.contact_name,null::text,null::uuid,null::text,
        null::uuid,null::text,null::text,null::text,null::uuid,null::timestamptz,
        array_remove(weft.contact_all_fields(),'name')
        from weft.contact_index_search(p_site,p_search,p_limit) s;
    else
      return query select f.* from weft.contacts_for_s21(
        p_search,p_email,p_kind,p_source,p_site,p_assignee,p_status,p_after,p_limit
      ) f;
    end if;
  end
  $$;

-- Snapshot the requested field by company and field, not by contact.
create index contact_custom_values_by_field on weft.contact_custom_values (company_id,field_id,contact_id);

create function weft.contact_unique_writable(p_viewer uuid,p_field uuid,p_bucket text) returns boolean
  language sql stable set search_path = ''
  as $$
    select not exists (select from weft.index_builds b
      where b.company_id = weft.current_company_id() and b.field_id = p_field
        and b.state = 'ready' and b.mode = 'unique')
      or weft.contact_index_wide_read(p_viewer,p_bucket)
  $$;

create function weft.contact_index_value_changed() returns trigger
  language plpgsql volatile set search_path = ''
  as $$
  declare
    live_contact boolean;
    active weft.index_builds%rowtype;
  begin
    if tg_op = 'UPDATE' and old.data is not distinct from new.data then return null; end if;
    if tg_op = 'DELETE' then
      update weft.index_builds b set dirty = true where b.company_id = old.company_id
        and b.field_id = old.field_id and b.state = 'building' and not b.dirty and old.data is not null;
      select b.* into active from weft.index_builds b where b.company_id = old.company_id
        and b.field_id = old.field_id and b.state = 'ready';
      if found then
        perform weft_index_io.remove(old.company_id,active.id,old.contact_id,null);
      end if;
      return null;
    end if;
    if (tg_op = 'INSERT' and new.data is null) then return null; end if;
    update weft.index_builds b set dirty = true where b.company_id = new.company_id
      and b.field_id = new.field_id and b.state = 'building' and not b.dirty;
    select b.* into active from weft.index_builds b where b.company_id = new.company_id
      and b.field_id = new.field_id and b.state = 'ready';
    if not found then return null; end if;
    if new.data is null then
      perform weft_index_io.remove(new.company_id,active.id,new.contact_id,null);
      return null;
    end if;
    select c.merged_into is null into live_contact from weft.contacts c
      where c.company_id = new.company_id and c.id = new.contact_id;
    perform weft_index_io.put(new.company_id,active.id,array[new.contact_id],
      array[weft.contact_index_key(active.salt,new.data)],array[live_contact]);
    return null;
  exception when unique_violation then
    raise exception using errcode = '22023', message = 'record_data', hint = 'record_duplicate';
  end
  $$;
create trigger contact_index_value_changed after insert or update of data or delete on weft.contact_custom_values
  for each row execute function weft.contact_index_value_changed();

create function weft.contact_index_contact_changed() returns trigger
  language plpgsql volatile set search_path = ''
  as $$
  begin
    -- The projection's liveness follows merge and its inverse. Uniqueness
    -- reserves the original value regardless of liveness.
    update weft.index_builds b set dirty = true
      where b.company_id = new.company_id and b.state = 'building' and not b.dirty
        and exists (select from weft.contact_custom_values v where v.company_id = b.company_id
          and v.contact_id = new.id and v.field_id = b.field_id and v.data is not null);
    perform weft_index_io.mark_live(new.company_id,array(
      select b.id from weft.index_builds b where b.company_id = new.company_id and b.state = 'ready'
    ),new.id,new.merged_into is null);
    return null;
  end
  $$;
create trigger contact_index_contact_changed after update of merged_into on weft.contacts
  for each row when ((old.merged_into is null) <> (new.merged_into is null))
  execute function weft.contact_index_contact_changed();

create function weft.contact_index_claim(p_job uuid,p_owner text,p_attempt integer) returns boolean
  language sql volatile set search_path = ''
  as $$
    select exists (select from weft.jobs j where j.company_id = weft.current_company_id() and j.id = p_job
      and j.kind = 'core.index.build' and j.state = 'leased' and j.lease_owner = p_owner
      and j.attempts = p_attempt and j.lease_expires_at > clock_timestamp())
  $$;

create function weft.contact_index_prepare(p_job uuid,p_owner text,p_attempt integer)
  returns table (id uuid,mode text)
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    build weft.index_builds%rowtype;
    after_id uuid;
    batch_limit integer := (weft.contact_index_limits()->>'cleanupBatch')::integer;
    contacts uuid[];
    keys bytea[];
    live boolean[];
  begin
    if not weft.contact_index_claim(p_job,p_owner,p_attempt) then return; end if;
    perform weft.lock_team(company);
    if not weft.contact_index_claim(p_job,p_owner,p_attempt) then return; end if;
    select b.* into build from weft.index_builds b where b.company_id = company and b.job_id = p_job;
    if not found then return; end if;
    if build.state not in ('queued','building') then return; end if;
    if build.state = 'queued' and build.version_id = weft.contact_index_tip() then
      loop
        select array_agg(v.contact_id order by v.contact_id),
          array_agg(v.key order by v.contact_id),array_agg(v.live order by v.contact_id)
        into contacts,keys,live
        from (
          select v.contact_id,weft.contact_index_key(build.salt,v.data) as key,c.merged_into is null as live
          from weft.contact_custom_values v
          join weft.contacts c on c.company_id = v.company_id and c.id = v.contact_id
          where v.company_id = company and v.field_id = build.field_id and v.data is not null
            and v.contact_id >= coalesce(after_id,'00000000-0000-0000-0000-000000000000'::uuid)
            and v.contact_id is distinct from after_id
          order by v.contact_id limit batch_limit
        ) v;
        exit when contacts is null;
        perform weft_index_io.put(company,build.id,contacts,keys,live);
        exit when cardinality(contacts) < batch_limit;
        after_id := contacts[batch_limit];
      end loop;
      update weft.index_builds b set state = 'building' where b.id = build.id;
    end if;
    return query select build.id,build.mode;
  end
  $$;

create function weft.contact_index_check(p_job uuid,p_owner text,p_attempt integer)
  returns boolean
  language sql volatile security definer set search_path = ''
  as $$
    select weft.contact_index_claim(p_job,p_owner,p_attempt) and exists (
      select from weft.index_builds b where b.company_id = weft.require_company() and b.job_id = p_job
        and b.state = 'building' and not b.dirty and b.version_id = weft.contact_index_tip()
    )
  $$;

create function weft.contact_index_valid(p_id uuid,p_unique boolean) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (select from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid = i.indexrelid
      where c.relname = 'contact_index_' || replace(p_id::text,'-','') ||
          case when p_unique then '_u' else '_s' end
        and i.indrelid in (select t.oid from pg_catalog.pg_class t
          join pg_catalog.pg_namespace n on n.oid = t.relnamespace
          where n.nspname = 'weft_index' and t.relname = 'keys' and t.relkind = 'r')
        and i.indisvalid and i.indisready and i.indisunique = p_unique)
  $$;

create function weft.contact_index_finish(p_job uuid,p_owner text,p_attempt integer,p_reason text)
  returns boolean
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    build weft.index_builds%rowtype;
    failure text;
    outcome text;
  begin
    if not weft.contact_index_claim(p_job,p_owner,p_attempt) then return false; end if;
    perform weft.lock_team(company);
    select b.* into build from weft.index_builds b where b.company_id = company and b.job_id = p_job
      and b.state in ('queued','building');
    if not found then return false; end if;
    failure := case
      when build.version_id is distinct from weft.contact_index_tip() then 'version_changed'
      when build.dirty then 'values_changed'
      when p_reason = 'duplicates' then 'duplicates'
      when p_reason is not null or build.state <> 'building' or not weft.contact_index_valid(build.id,false)
        or (build.mode = 'unique' and not weft.contact_index_valid(build.id,true)) then 'worker'
    end;
    outcome := case when failure is null then 'ready'
      when failure in ('version_changed','values_changed') then 'superseded' else 'failed' end;
    if not weft.finish_job(p_job,p_owner,p_attempt,
      case when failure is null then 'succeeded' else 'failed' end,failure) then return false; end if;
    if outcome = 'ready' then
      update weft.index_builds b set state = 'retired'
        where b.company_id = company and b.field_id = build.field_id and b.state = 'ready';
    end if;
    update weft.index_builds b set state = outcome,reason = failure where b.id = build.id;
    return true;
  end
  $$;

-- The existing S04 sweep limits attempts to five. Recover any abandoned
-- generation even when its last worker died before it could report a result.
create function weft.contact_index_cleanup_candidate() returns uuid
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    candidate uuid;
  begin
    update weft.index_builds b set state = 'failed',reason = 'worker'
      from weft.jobs j where b.company_id = company and j.company_id = b.company_id and j.id = b.job_id
        and b.state in ('queued','building') and j.state in ('dead','failed');
    select b.id into candidate from weft.index_builds b where b.company_id = company
      and b.state in ('failed','retired','superseded') and not b.cleaned order by b.id limit 1;
    return candidate;
  end
  $$;

create function weft.contact_index_cleanup(p_id uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    removed_job uuid;
  begin
    if not exists (select from weft.index_builds b where b.company_id = company and b.id = p_id
          and b.state in ('failed','retired','superseded') and not b.cleaned) then return; end if;
    if not weft_index_io.remove(company,p_id,null,
      (weft.contact_index_limits()->>'cleanupBatch')::integer) then return; end if;
    update weft.index_builds b set cleaned = true where b.id = p_id and b.state in ('failed','superseded');
    delete from weft.index_builds b where b.id = p_id and b.state = 'retired' returning b.job_id into removed_job;
    delete from weft.jobs j where j.company_id = company and j.id = removed_job;
  end
  $$;

create or replace function weft.contact_custom_settings() returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    schema_doc jsonb;
  begin
    if not weft.contact_custom_manage(viewer,company) then return null; end if;
    select v.schema into schema_doc from weft.record_types t join weft.record_type_versions v
      on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
     where t.company_id = company and t.contact_custom;
    return jsonb_build_object('schema',coalesce(schema_doc,weft.contact_custom_empty_schema())::text,
      'limits',weft.record_contract_limits(),
      'indexes',weft.contact_index_manageable(viewer,schema_doc),
      'indexLimits',weft.contact_index_limits(),'privateKeys',(
        select coalesce(jsonb_agg(f.key order by f.key),'[]') from weft.contact_custom_fields f
         where f.company_id = company and f.grant_field = 'private_custom_fields'
      ));
  end
  $$;

create or replace function weft.contact_custom_write(p_call uuid,p_action text,p_contact uuid,p_input jsonb)
  returns text[] language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[];
    item weft.contact_custom_fields%rowtype;
    slot weft.contact_custom_values%rowtype;
    pinned weft.record_type_versions%rowtype;
    chosen_field uuid;
    snapshot text[];
    source weft.audit_facts%rowtype;
    new_data jsonb;
    error_hint text;
  begin
    if p_action not in ('core.contact.custom_value_changed','core.contact.private_custom_value_changed') then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    perform weft.team_effect(p_call,p_action,'contact',p_contact);
    viewer := weft.require_full_person();
    if p_input ? 'sourceFact' then
      select f.* into source from weft.audit_facts f where f.company_id = company
        and f.id = weft.record_contract_uuid(p_input->'sourceFact')
        and f.action_id = p_action and f.target_id = p_contact;
      snapshot := weft.contact_custom_snapshot(viewer,source);
      if snapshot is null then raise exception using errcode = '42501', message = 'contact custom fields denied'; end if;
      chosen_field := snapshot[1]::uuid;
    else
      chosen_field := weft.record_contract_uuid(p_input->'fieldId');
    end if;
    fields := weft.contact_custom_mask(viewer,p_contact);
    select f.* into item from weft.contact_custom_fields f
      where f.company_id = company and f.id = chosen_field and f.grant_field = any(fields)
        and weft.contact_custom_action(f.grant_field) = p_action;
    if not found or not weft.contact_unique_writable(viewer,item.id,item.grant_field) then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    select v.* into slot from weft.contact_custom_values v
      where v.company_id = company and v.contact_id = p_contact and v.field_id = item.id;
    if slot.version_id is null then
      select v.* into pinned from weft.record_types t join weft.record_type_versions v
        on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
       where t.company_id = company and t.contact_custom;
    else
      select v.* into pinned from weft.record_type_versions v where v.company_id = company and v.id = slot.version_id;
    end if;
    if snapshot is not null then new_data := snapshot[2]::jsonb;
    elsif p_input->'clear' is distinct from 'true'::jsonb then
      new_data := weft.record_contract_json(p_input,'value','dataBytes');
    end if;
    if new_data is not null and weft.record_schema_matches(pinned.schema,jsonb_build_object(item.key,new_data)) is not true then
      raise exception using errcode = '22023', message = 'record_data';
    end if;
    if slot.data is not distinct from new_data then return null; end if;
    insert into weft.contact_custom_values (company_id,contact_id,field_id,version_id,data)
      values (company,p_contact,item.id,pinned.id,new_data)
      on conflict (company_id,contact_id,field_id) do update set data = excluded.data;
    snapshot := array[item.id::text,slot.data::text,weft.contact_custom_digest(pinned.id,new_data),new_data::text];
    update weft.team_effects e set previous = snapshot where e.id = p_call;
    return snapshot;
  exception when invalid_parameter_value then
    get stacked diagnostics error_hint = pg_exception_hint;
    if p_input ? 'sourceFact' and error_hint = 'record_duplicate' then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    raise;
  end
  $$;

create or replace function weft.contact_custom_for(p_contact uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[] := weft.contact_custom_mask(viewer,p_contact);
    contact weft.contacts%rowtype;
    schema_doc jsonb;
  begin
    if not fields && '{custom_fields,private_custom_fields}' then return null; end if;
    select c.* into contact from weft.contacts c where c.company_id = company and c.id = p_contact;
    select v.schema into schema_doc from weft.record_types t join weft.record_type_versions v
      on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
     where t.company_id = company and t.contact_custom;
    if schema_doc is null then return null; end if;
    return jsonb_build_object('limits',weft.record_contract_limits(),'fields',(
      select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'key',f.key,
        'label',coalesce(schema_doc->'properties'->f.key->>'title',f.key),
        'value',v.data::text,
        'access',case f.grant_field when 'custom_fields' then 'team' else 'owner' end,
        'edit',weft.grant_covers(viewer,'contact','update',array[f.grant_field],
          p_contact,array[contact.site_id],contact.assignee)
          and weft.contact_unique_writable(viewer,f.id,f.grant_field)) order by f.key),'[]')
        from weft.contact_custom_fields f left join weft.contact_custom_values v
          on v.company_id = f.company_id and v.field_id = f.id and v.contact_id = p_contact
       where f.company_id = company and f.grant_field = any(fields)
    ));
  end
  $$;

create or replace function weft.contact_custom_snapshot(p_viewer uuid,f weft.audit_facts) returns text[]
  language plpgsql stable set search_path = ''
  as $$
  declare
    previous text[];
    item weft.contact_custom_fields%rowtype;
    current_value weft.contact_custom_values%rowtype;
    fields text[] := weft.contact_custom_mask(p_viewer,f.target_id);
  begin
    if f.id is null then return null; end if;
    if f.action_version <> 1 or f.outcome <> 'succeeded' or f.target_kind <> 'contact'
      or f.retain_until <= statement_timestamp() then return null; end if;
    select array[a.body->'previous'->>0,a.body->'previous'->>1,a.body->'previous'->>2] into previous
      from weft.audit_content a where a.company_id = f.company_id and a.fact_id = f.id
        and a.expires_at > statement_timestamp();
    if previous is null then return null; end if;
    select d.* into item from weft.contact_custom_fields d
      where d.company_id = f.company_id and d.id = previous[1]::uuid
        and d.grant_field = any(fields) and weft.contact_custom_action(d.grant_field) = f.action_id;
    if not found or not weft.contact_unique_writable(p_viewer,item.id,item.grant_field) then return null; end if;
    select v.* into current_value from weft.contact_custom_values v
      where v.company_id = f.company_id and v.contact_id = f.target_id and v.field_id = item.id;
    if not found or weft.contact_custom_digest(current_value.version_id,current_value.data)
                   is distinct from previous[3] then return null; end if;
    perform weft.audit_admitted('user',p_viewer::text,f.action_id,1,'contact',f.target_id);
    return previous;
  exception when insufficient_privilege then return null;
  end
  $$;

revoke all on function weft.contact_index_limits(),weft.contact_index_tip(),
  weft.contact_index_wide_read(uuid,text),weft.contact_index_key(uuid,jsonb),
  weft.contact_index_request(uuid,uuid,jsonb),weft.contact_index_manageable(uuid,jsonb),
  weft.contact_custom_publish(uuid,uuid,jsonb),weft.contact_index_search(uuid,text,integer),
  weft.contacts_for(text,text,text,text,uuid,uuid,uuid,uuid,integer),
  weft.contact_unique_writable(uuid,uuid,text),weft.contact_index_value_changed(),
  weft.contact_index_contact_changed(),weft.contact_index_claim(uuid,text,integer),
  weft.contact_index_prepare(uuid,text,integer),weft.contact_index_check(uuid,text,integer),
  weft.contact_index_valid(uuid,boolean),weft.contact_index_finish(uuid,text,integer,text),
  weft.contact_index_cleanup_candidate(),weft.contact_index_cleanup(uuid)
  from public;
grant execute on function weft.contact_custom_publish(uuid,uuid,jsonb),
  weft.contacts_for(text,text,text,text,uuid,uuid,uuid,uuid,integer) to weft_business;
grant execute on function weft.contact_index_prepare(uuid,text,integer),
  weft.contact_index_check(uuid,text,integer),weft.contact_index_finish(uuid,text,integer,text),
  weft.contact_index_cleanup_candidate(),weft.contact_index_cleanup(uuid) to weft_indexer;

-- The S04 signature and grants stay unchanged. A pass enables index claims
-- only while its separate connection holds the DDL lock. Old workers can
-- still claim every job they understand and leave the new kind queued.
create or replace function weft.claim_job(p_owner text, p_lease_seconds integer) returns setof weft.jobs
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    perform weft.require_owner(p_owner);
    perform weft.require_lease_seconds(p_lease_seconds);
    return query
    with picked as (
      select q.id from weft.jobs q
       where q.state = 'queued' and q.available_at <= pg_catalog.clock_timestamp()
         and (q.kind <> 'core.index.build'
           or current_setting('weft.claim_index_build',true) = 'on')
       order by q.available_at, q.id
       for update skip locked
       limit 1
    )
    update weft.jobs j
       set state = 'leased',
           lease_owner = p_owner,
           lease_expires_at =
             pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds),
           attempts = j.attempts + 1
      from picked
     where j.id = picked.id
    returning j.*;
  end
  $$;
