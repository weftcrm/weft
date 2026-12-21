-- SPDX-License-Identifier: AGPL-3.0-only
-- Preserve former links without letting them authorize reads or writes.
alter table weft.record_subjects add column ended_at timestamptz,
  drop constraint record_subjects_company_id_kind_record_id_subject_id_key;
create unique index live_subjects on weft.record_subjects(company_id,kind,record_id,subject_id)
  where ended_at is null;

alter function weft.plugin_card_shape(jsonb) rename to company_card_shape;
create function weft.plugin_card_shape(p_card jsonb) returns boolean language plpgsql immutable set search_path='' as $$
declare
  schemas jsonb := p_card#>'{data,companySchemas}';
  types jsonb := p_card#>'{data,adds,companyRecordTypes}';
  evidence jsonb := p_card#>'{data,consentEvidence}';
  names jsonb := evidence->'fields';
  fields jsonb := schemas->(evidence->>'state')->'publicFields';
begin
  if weft.company_card_shape(p_card) is not true then return false; end if;
  if exists(select from jsonb_each(schemas) s where (types ? s.key) is not true
    or coalesce(s.value->>'visibility','any') not in ('any','all')) then return false; end if;
  if evidence is null then return true; end if;
  if jsonb_typeof(fields) is distinct from 'object' or jsonb_typeof(names) is distinct from 'object'
    or exists(select from jsonb_each(names) n where jsonb_typeof(n.value)<>'string'
      or n.key not in ('purpose','proofRef','revoked','revokedAt'))
    then return false; end if;
  return (types ? (evidence->>'proof') and types ? (evidence->>'state')
    and evidence->>'proof'<>evidence->>'state'
    and jsonb_array_length(evidence->'purposes') between 1 and 64
    and not exists(select from jsonb_array_elements(evidence->'purposes') v
      where jsonb_typeof(v)<>'string' or v#>>'{}' !~ '^[a-z][a-z0-9_.-]{0,63}$')
    and names->>'purpose'<>names->>'proofRef'
    and fields->>(names->>'purpose')='text' and fields->>(names->>'proofRef')='text'
    and fields->>(names->>'revoked')='boolean'
    and (not names ? 'revokedAt' or fields->>(names->>'revokedAt')='timestamp')) is true;
exception when data_exception then return false;
end $$;
revoke all on function weft.plugin_card_shape(jsonb) from public;

-- Resolve only restricted history against the current assignment. Ordinary
-- history keeps its original site checks. Never rewrite a subject on merge.
create or replace function weft.subjects_visible(viewer uuid,item_kind text,item uuid,writing boolean default false)
returns boolean language sql stable set search_path='' as $$
  with recursive subjects(id,restricted) as (
    select subject_id,restricted from weft.record_subjects
      where company_id=weft.require_company() and kind=item_kind and record_id=item and ended_at is null
    union
    select c.merged_into,s.restricted from subjects s join weft.contacts c on c.id=s.id
      where c.company_id=weft.require_company() and c.merged_into is not null
  ), required as (select case when item_kind='activity' then 'activities' else 'notes' end as field)
  select not exists(select from subjects s cross join required join weft.contacts c on true
    where c.company_id=weft.require_company() and c.id=s.id and (not s.restricted or item_kind not in ('note','activity','plugin','record') or c.merged_into is null)
      and (viewer is not null and (not s.restricted or viewer=c.assignee)
        and field=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
        and (not writing or weft.grant_covers(viewer,'contact','update',array[field],c.id,array[c.site_id],c.assignee))) is not true)
$$;

create or replace function weft.company_link(viewer uuid,item uuid,writing boolean) returns uuid
language sql stable set search_path='' as $$
  with recursive links(id,restricted,allowed) as (
    select subject_id,restricted,true from weft.record_subjects
      where company_id=weft.require_company() and kind='plugin' and record_id=item and ended_at is null
    union
    select c.merged_into,l.restricted,l.allowed and (l.restricted or weft.company_contact_allowed(viewer,c,false,writing))
      from links l join weft.contacts c on c.id=l.id
      where c.company_id=weft.require_company() and c.merged_into is not null
  ), resolved as (
    select c.id,(l.allowed and weft.company_contact_allowed(viewer,c,l.restricted,writing)) is true as allowed
      from links l join weft.contacts c on c.id=l.id
      where c.company_id=weft.require_company() and c.merged_into is null
  )
  select id from resolved where allowed and (writing or not exists(select from resolved where not allowed)
    or not exists(select from weft.plugin_company_records d join weft.plugins p on p.id=d.plugin
      where d.company_id=weft.require_company() and d.id=item
        and p.manifest->'data'->'companySchemas'->d.resource->>'visibility'='all'))
    order by id limit 1
$$;

alter table weft.private_assets add column consent_purpose text,
  add column bindings jsonb not null default '{}';

create function weft.valid_evidence(subject uuid,purpose text,binding jsonb)
returns boolean language sql stable set search_path='' as $$
  select exists(
    select from weft.plugin_company_records st
      join weft.plugins p on p.company_id=st.company_id and p.id=st.plugin and p.state='enabled'
      join weft.plugin_company_records proof on proof.company_id=st.company_id and proof.plugin=p.id
      cross join lateral (select p.manifest#>'{data,consentEvidence}' as e) spec
      cross join lateral (select e->'fields' as f) mapping
    where st.company_id=weft.require_company() and st.id=(binding->>'state')::uuid
      and proof.id=(binding->>'proof')::uuid and proof.version=(binding->>'proofVersion')::integer
      and st.version=(binding->>'version')::integer and st.resource=e->>'state' and proof.resource=e->>'proof'
      and (e->'purposes') ? purpose and st.value->(f->>'purpose')=to_jsonb(purpose)
      and st.value->(f->>'proofRef')=to_jsonb(proof.record_key)
      and st.value->(f->>'revoked')='false'::jsonb
      and (not f ? 'revokedAt' or coalesce(st.value->(f->>'revokedAt'),'null')='null')
      and 2=(select count(*) from weft.record_subjects s where s.company_id=st.company_id
        and s.kind='plugin' and s.record_id in (st.id,proof.id) and s.subject_id=subject and s.ended_at is null))
$$;
revoke all on function weft.valid_evidence(uuid,text,jsonb) from public;

create or replace function weft.asset_visible(p_asset uuid) returns boolean
language plpgsql stable set search_path='' as $$
declare viewer uuid := weft.require_web_credential();
begin
  return (select bool_and((c.assignee=viewer and c.merged_into is null
      and ('files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)))
      and (a.purpose='operational' or weft.valid_evidence(c.id,a.consent_purpose,a.bindings->c.id::text))) is true) is true
    from weft.private_assets a join weft.record_subjects s on s.company_id=a.company_id and s.record_id=a.id
    join weft.contacts c on c.company_id=s.company_id and c.id=s.subject_id
    where a.company_id=weft.require_company() and a.id=p_asset and a.revoked_at is null and s.kind='asset');
end $$;

-- Serialize issuance with changes to the evidence and its bindings.
create or replace function weft.asset_link(p_asset uuid,p_hash bytea,p_seconds integer) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  if p_hash is null or (p_seconds between 1 and 604800) is not true
    or weft.asset_visible(p_asset) is not true then return false; end if;
  update weft.private_assets set link_hash=p_hash,expires_at=clock_timestamp()+make_interval(secs=>p_seconds)
    where company_id=weft.require_company() and id=p_asset and revoked_at is null;
  return found;
end $$;

create function weft.asset_authorized(p_asset uuid,p_hash bytea) returns boolean
language sql volatile security definer set search_path='' as $$
  select exists(select from weft.private_assets a where a.company_id=weft.require_company()
    and a.id=p_asset and a.link_hash=p_hash and a.expires_at>clock_timestamp() and weft.asset_visible(a.id))
$$;
revoke all on function weft.asset_authorized(uuid,bytea) from public;
grant execute on function weft.asset_authorized(uuid,bytea) to weft_business;
-- Versioned changes share the existing write lock, context budget and fact path.
create or replace function weft.company_record(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_key text,p_read text[],p_fields jsonb,p_version integer,p_receipt uuid) returns jsonb
language plpgsql volatile set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid;
  ctx weft.plugin_contexts%rowtype;
  card weft.plugins%rowtype;
  item weft.plugin_company_records%rowtype;
  needed text[];
  linked uuid;
  fact uuid := gen_random_uuid();
  action_name text;
  subject uuid;
  active weft.record_subjects%rowtype;
  evidence jsonb;
  binding jsonb;
  asset_id uuid;
  purpose_name text;
  mapping jsonb;
begin
  if p_op <> 'read' then perform weft.lock_team(tenant); end if;
  viewer := weft.require_web_credential();
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found or ((card.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) is not true then
    return '{"status":"denied"}';
  end if;
  ctx := weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp());
  if ctx.id is null then return '{"status":"denied"}'; end if;
  if (p_key ~ '^[a-z0-9][a-z0-9_-]{0,62}$') is not true or p_receipt is not null then
    return '{"status":"invalid"}';
  end if;
  if p_op='read' and p_read is not null then
    needed := p_read;
    if cardinality(needed) not between 1 and 4 or array_ndims(needed)<>1 or array_lower(needed,1)<>1
      or (select count(distinct f) from unnest(needed) f)<>cardinality(needed)
      or not needed <@ array['record_key','version','label','value']
      then return '{"status":"invalid"}'; end if;
  elsif p_op in ('link','unlink','bindAsset') then
    if p_version is null or p_version<1 or jsonb_typeof(p_fields) is distinct from 'object'
      or (p_fields->>'subject' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') is not true
      then return '{"status":"invalid"}'; end if;
    subject := (p_fields->>'subject')::uuid;
    needed := array['value'];
  elsif p_op in ('create','update') and jsonb_typeof(p_fields)='object' then
    needed := array(select jsonb_object_keys(p_fields));
    if (p_fields ? 'label' and (jsonb_typeof(p_fields->'label')<>'string' or octet_length(p_fields->>'label') not between 1 and 256))
      or pg_column_size(p_fields->'value')>16384 then return '{"status":"invalid"}'; end if;
    if p_op='create' then
      if p_version is not null or cardinality(needed)<>3 or not needed <@ array['label','value','policy']
        then return '{"status":"invalid"}'; end if;
      needed := array['record_key','label','value'];
      -- A write-only grant must not double as an existence probe.
      if not exists (select from jsonb_array_elements(card.manifest#>'{data,grants}') g
          where g->>'resource'=p_resource and g->>'op'='read'
            and (g->'fields') ?| array['record_key','label','value','version']) then
        return '{"status":"denied"}';
      end if;
    elsif p_version is null or p_version<1 or cardinality(needed)=0 or not needed <@ array['label','value']
      then return '{"status":"invalid"}'; end if;
  else return '{"status":"invalid"}';
  end if;
  if not weft.company_declared(card.manifest,p_resource,
    case when p_op in ('link','unlink','bindAsset') then 'update' else p_op end,needed) then return '{"status":"denied"}'; end if;
  update weft.plugin_contexts set calls_used=calls_used+1
    where id=ctx.id and calls_used<16 and expires_at>clock_timestamp();
  if not found then return '{"status":"budget_exceeded"}'; end if;

  if p_op='read' then
    select d.* into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
      and d.resource=p_resource and d.record_key=p_key and weft.company_link(viewer,d.id,false) is not null;
    if not found then return '{"status":"denied"}'; end if;
    return jsonb_build_object('status','ok','record',
      (select jsonb_object_agg(key,value) from jsonb_each(to_jsonb(item)) where key=any(needed)));
  end if;
  select * into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
    and d.resource=p_resource and d.record_key=p_key for update;
  if found then
    linked := weft.company_link(viewer,item.id,true);
    -- Joint visibility also gates writes, before disclosing a version.
    if linked is null or (card.manifest->'data'->'companySchemas'->p_resource->>'visibility'='all'
        and weft.company_link(viewer,item.id,false) is null) then return '{"status":"denied"}'; end if;
    if p_op='create' then return '{"status":"record_exists"}'; end if;
    evidence := card.manifest#>'{data,consentEvidence}';
    mapping := evidence->'fields';
    if subject is not null then
      select * into active from weft.record_subjects s where s.company_id=tenant and s.kind='plugin'
        and s.record_id=item.id and s.ended_at is null
        and (p_op='link' or s.subject_id=subject) order by s.restricted desc limit 1;
      -- End the original link, checking the current survivor for an unlink.
      if not found or not exists(
        with recursive targets(id) as (
          select subject
          union
          select c.merged_into from targets t join weft.contacts c on c.id=t.id
            where p_op='unlink' and c.company_id=tenant and c.merged_into is not null
        )
        select from targets t join weft.contacts c on c.id=t.id
          where c.company_id=tenant and c.merged_into is null
            and weft.company_contact_allowed(viewer,c,active.restricted,true))
        then return '{"status":"denied"}'; end if;
    end if;
    if item.version<>p_version then
      return jsonb_build_object('status','version_conflict','current_version',item.version);
    end if;
    action_name := 'core.plugin.record.updated';
    if p_op='bindAsset' then
      purpose_name := p_fields->>'purpose';
      if (item.resource=evidence->>'state' and (evidence->'purposes') ? purpose_name
          and weft.company_declared(card.manifest,evidence->>'proof','read',array['version'])
          and p_fields->>'asset' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') is not true
        then return '{"status":"denied"}'; end if;
      asset_id := (p_fields->>'asset')::uuid;
      select jsonb_build_object('proof',d.id,'proofVersion',d.version,'state',item.id,'version',item.version)
        into binding from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
          and d.resource=evidence->>'proof' and d.record_key=p_fields->>'proof'
          and to_jsonb(d.version)=p_fields->'proofVersion' and weft.company_link(viewer,d.id,false) is not null;
      if not found or not weft.valid_evidence(subject,purpose_name,binding) then return '{"status":"denied"}'; end if;
      update weft.private_assets a set consent_purpose=purpose_name,link_hash=null,expires_at=null,
        bindings=bindings || jsonb_build_object(subject::text,binding)
        where a.company_id=tenant and a.id=asset_id and a.purpose='consent' and a.revoked_at is null
          and (a.consent_purpose is null or a.consent_purpose=purpose_name)
          and exists(select from weft.record_subjects s where s.company_id=tenant and s.kind='asset'
            and s.record_id=a.id and s.subject_id=subject)
          and not exists(select from weft.record_subjects s join weft.contacts c on c.id=s.subject_id
            where s.company_id=tenant and s.kind='asset' and s.record_id=a.id
              and (c.merged_into is not null or c.assignee is distinct from viewer or
                ('files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))) is not true));
      if not found then return '{"status":"denied"}'; end if;
    else
      if p_op='link' then
        if 64<=(select count(*) from weft.record_subjects where company_id=tenant and kind='plugin'
          and record_id=item.id and ended_at is null) then return '{"status":"denied"}'; end if;
        insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
          values(tenant,'plugin',item.id,subject,active.origin,active.label,active.restricted) on conflict do nothing;
        if not found then return '{"status":"denied"}'; end if;
      elsif p_op='unlink' then
        if not exists(select from weft.record_subjects where company_id=tenant and kind='plugin'
          and record_id=item.id and subject_id<>subject and ended_at is null) then return '{"status":"denied"}'; end if;
        update weft.record_subjects set ended_at=clock_timestamp() where id=active.id;
      else
        -- Revocation is terminal for this state record, including after rebinding.
        if item.resource=evidence->>'state' and p_fields ? 'value' and
          (item.value->(mapping->>'revoked')='true'::jsonb or
           coalesce(item.value->(mapping->>'revokedAt'),'null')<>'null') then return '{"status":"denied"}'; end if;
      end if;
      update weft.plugin_company_records set
        label=case when p_op='update' then coalesce(p_fields->>'label',item.label) else item.label end,
        value=case when p_op='update' then coalesce(p_fields->'value',item.value) else item.value end,
        version=item.version+1 where id=item.id returning * into item;
    end if;
  elsif p_op='create' then
    begin
      insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
        values(tenant,card.id,p_resource,p_key,p_fields->>'label',p_fields->'value') returning * into item;
      perform weft.bind_subjects('plugin',item.id,ctx.target,p_fields->'policy');
    exception when data_exception or insufficient_privilege or unique_violation then
      return '{"status":"denied"}';
    end;
    linked := ctx.target;
    action_name := 'core.plugin.record.created';
  else return '{"status":"denied"}';
  end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web',action_name,1,'contact',linked,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web',action_name,1,'contact',linked,
    jsonb_build_object('operation',p_op,'installation',card.id,'record_id',item.id,'version',item.version));
  perform weft.close_attempt_row(fact);
  return jsonb_build_object('status','saved','record_key',p_key,'version',item.version,'fact_id',fact);
end $$;

create or replace function weft.activity_origin_visible(p_person uuid,p_activity weft.activities)
returns boolean language sql stable set search_path = '' as $$
  select (weft.activity_origin_visible_base(p_person,p_activity) or exists(
    select from weft.record_subjects s where s.company_id=p_activity.company_id
      and s.kind='activity' and s.record_id=p_activity.id and s.restricted))
     and weft.subjects_visible(p_person,'activity',p_activity.id)
$$;

create or replace function weft.contact_activities_for(p_contact uuid, p_after uuid, p_people_prefix text)
  returns jsonb
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    scopes pg_catalog.text[] := weft.activity_read_scopes(person);
    sites pg_catalog.uuid[] := weft.person_sites(person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
    target weft.contacts%rowtype;
    fields pg_catalog.text[];
    can_add pg_catalog.bool;
    zone pg_catalog.text;
    after_time pg_catalog.timestamp;
    assignees pg_catalog.jsonb := '[]';
    wanted pg_catalog.text := left(regexp_replace(coalesce(p_people_prefix, ''),
      U&'[\0001-\001F\007F-\009F]', '', 'g'), 200);
    prefix pg_catalog.text := replace(replace(replace(lower(btrim(wanted)),
      '!', '!!'), '%', '!%'), '_', '!_') || '%';
  begin
    select c.* into target from weft.contacts c
     where c.company_id = company and c.id = p_contact and c.merged_into is null;
    if not found then return null; end if;
    fields := weft.visible_fields(person, 'contact', target.id, array[target.site_id], target.assignee);
    if not ('activities' = any (fields)) then return null; end if;
    can_add := weft.grant_covers(person, 'contact', 'update', '{activities}',
      target.id, array[target.site_id], target.assignee);
    if can_add then
      select coalesce(s.time_zone, c.time_zone) into zone
        from weft.sites s join weft.companies c on c.id = s.company_id
       where s.company_id = company and s.id = target.site_id;
      select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name)
        order by (u.id <> person), u.search_name, u.id), '[]')
        into assignees
        from (
          select u.id, weft.person_name_for(person, u.id) as name,
                 lower(u.name) collate pg_catalog."C" as search_name
            from weft_auth.users u where u.id = person
          union all
          (select u.id, u.name, lower(u.name) collate pg_catalog."C" as search_name
             from weft_auth.users u
            where length(btrim(wanted)) >= 2 and u.id <> person and u.deactivated_at is null
              and lower(u.name) collate pg_catalog."C" like prefix escape '!'
              and weft.person_name_for(person, u.id) is not null
            order by search_name, u.id limit 49)
        ) u;
    end if;
    select a.scheduled_local into after_time from weft.activities a
     where a.company_id = company and a.contact_id = p_contact and a.id = p_after
       and weft.activity_origin_visible(person, a);
    return (
      with page as materialized (
        select a from weft.activities a
          left join lateral (
            select o.* from weft.contacts o
             where a.origin_id <> a.contact_id and o.company_id = a.company_id and o.id = a.origin_id
               and weft.activity_scope_allows(person, scopes, sites, within_sites, o)
             offset 0
          ) origin on true
         where a.company_id = company and a.contact_id = p_contact
           and (a.scheduled_local, a.id) < (coalesce(after_time, 'infinity'), p_after)
           and case when a.origin_id = a.contact_id then weft.subjects_visible(person,'activity',a.id)
                    when origin.id is not null or exists(select from weft.record_subjects s
                      where s.company_id=company and s.kind='activity' and s.record_id=a.id and s.restricted)
                      then weft.activity_origin_visible(person, a)
                    else false end
         order by a.scheduled_local desc, a.id desc limit 51
      ), shown as (
        select p.a from page p order by (p.a).scheduled_local desc, (p.a).id desc limit 50
      )
      select jsonb_build_object(
        'canAdd', can_add, 'timeZone', zone, 'assignees', assignees,
        'editableTasks', coalesce((select jsonb_agg((s.a).id order by (s.a).id) from shown s
          where can_add and (s.a).kind = 'task' and weft.task_origin_writable(
            person, company, p_contact, (s.a).origin_id)), '[]'),
        'rows', coalesce((select jsonb_agg(weft.activity_projection(s.a, person,
          case when 'name' = any (fields) then target.name end)
          order by (s.a).scheduled_local desc, (s.a).id desc) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50 then
          (select (s.a).id from shown s order by (s.a).scheduled_local, (s.a).id limit 1) end
      )
    );
  end
  $$;

create or replace function weft.review_record(p_kind text, p_id uuid, p_reason text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  perform weft.lock_team(tenant);
  if not exists (select from weft.record_subjects s where s.company_id = tenant
        and s.kind = p_kind and s.record_id = p_id and s.restricted and s.ended_at is null)
    or not weft.subjects_visible(viewer,p_kind,p_id,true)
    or (p_kind = 'record' and not ('data' = any(weft.contract_fields(viewer,'record',p_id))))
    or (p_kind = 'plugin' and not exists (
      select from weft.plugin_data d join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
       where d.company_id=tenant and d.id=p_id and p.state='enabled'
      union all
      select from weft.plugin_company_records d join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
       where d.company_id=tenant and d.id=p_id and p.state='enabled'))
    or (p_kind = 'activity' and not exists (select from weft.activities where id=p_id))
    or (p_kind = 'note' and not exists (select from weft.notes where id=p_id)) then
    raise exception 'review denied' using errcode = '42501';
  end if;
  insert into weft.record_reviews(company_id,kind,record_id,reviewer,reason)
    values (tenant,p_kind,p_id,viewer,p_reason);
  update weft.record_subjects set restricted=false
    where company_id=tenant and kind=p_kind and record_id=p_id and ended_at is null;
end $$;
