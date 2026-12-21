-- SPDX-License-Identifier: AGPL-3.0-only
-- Site membership is mandatory even when an all-scope grant supplies the
-- fields. Link issuance, full downloads, authorization and every chunk
-- (including header verification) all use asset_visible.
create or replace function weft.asset_visible(p_asset uuid) returns boolean
language plpgsql stable set search_path='' as $$
declare viewer uuid := weft.require_web_credential();
begin
  return (select bool_and((c.site_id=any(weft.person_sites(viewer)) and c.assignee=viewer and c.merged_into is null
      and ('files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)))
      and (a.purpose='operational' or weft.valid_evidence(c.id,a.consent_purpose,a.bindings->c.id::text))) is true) is true
    from weft.private_assets a join weft.record_subjects s on s.company_id=a.company_id and s.record_id=a.id
    join weft.contacts c on c.company_id=s.company_id and c.id=s.subject_id
    where a.company_id=weft.require_company() and a.id=p_asset and a.revoked_at is null and s.kind='asset');
end $$;

-- Keep assignment resolution on the survivor, but check sites on every hop.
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
    where c.company_id=weft.require_company() and c.id=s.id and ((c.site_id=any(weft.person_sites(viewer))) is not true
      or ((not s.restricted or item_kind not in ('note','activity','plugin','record','conversation_message') or c.merged_into is null)
      and (viewer is not null and (not s.restricted or viewer=c.assignee)
        and field=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
        and (not writing or weft.grant_covers(viewer,'contact','update',array[field],c.id,array[c.site_id],c.assignee))) is not true)))
$$;

create or replace function weft.company_contact_allowed(viewer uuid,c weft.contacts,restricted boolean,writing boolean)
returns boolean language sql stable set search_path='' as $$
  select c.site_id=any(weft.person_sites(viewer)) and (not restricted or c.assignee=viewer)
    and 'notes'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
    and (not writing or weft.grant_covers(viewer,'contact','update',array['notes'],c.id,array[c.site_id],c.assignee))
$$;

-- Visibility any/all controls field and assignment checks only. One
-- out-of-site path blocks reads, writes and number lookups in both modes.
create or replace function weft.company_link(viewer uuid,item uuid,writing boolean) returns uuid
language sql stable set search_path='' as $$
  with recursive links(id,restricted,allowed,in_site) as (
    select subject_id,restricted,true,true from weft.record_subjects
      where company_id=weft.require_company() and kind='plugin' and record_id=item and ended_at is null
    union
    select c.merged_into,l.restricted,l.allowed and (l.restricted or weft.company_contact_allowed(viewer,c,false,writing)),
      l.in_site and c.site_id=any(weft.person_sites(viewer))
      from links l join weft.contacts c on c.id=l.id
      where c.company_id=weft.require_company() and c.merged_into is not null
  ), resolved as (
    select c.id,l.in_site and c.site_id=any(weft.person_sites(viewer)) as in_site,
      (l.allowed and weft.company_contact_allowed(viewer,c,l.restricted,writing)) is true as allowed
      from links l join weft.contacts c on c.id=l.id
      where c.company_id=weft.require_company() and c.merged_into is null
  )
  select id from resolved where allowed and not exists(select from resolved where in_site is not true)
    and (writing or not exists(select from resolved where not allowed)
    or not exists(select from weft.plugin_company_records d join weft.plugins p on p.id=d.plugin
      where d.company_id=weft.require_company() and d.id=item
        and p.manifest->'data'->'companySchemas'->d.resource->>'visibility'='all'))
    order by id limit 1
$$;

-- After-sales queues and prospective assignees require both sites.
create or replace function weft.after_access(reader uuid,c weft.contacts,ord uuid,writing boolean,site uuid)
returns boolean language sql stable set search_path='' as $$
  select c.company_id=weft.require_company() and c.merged_into is null
    and exists(select from weft.plugins where company_id=c.company_id and plugin_id='com.weft.after-sales'
      and manifest->>'publisher'='weft' and state='enabled')
    and array[site,c.site_id] <@ weft.person_sites(reader)
    and weft.grant_covers(reader,'contact','read','{name,activities}',c.id,array[c.site_id],c.assignee)
    and (not writing or weft.grant_covers(reader,'contact','update','{activities}',c.id,array[c.site_id],c.assignee))
    and (ord is null or exists(select from weft.order_revisions r join weft.quotes q
      on q.company_id=r.company_id and q.id=r.quote_id where r.company_id=c.company_id and r.id=ord
        and q.contact_id=c.id and q.status='accepted'
        and weft.grant_covers(reader,'quote','read','{title,lines}',q.id,array[c.site_id],c.assignee))
      or exists(select from weft.sales_revisions r where r.company_id=c.company_id and r.kind='order'
        and r.id=ord and r.payload->>'purpose'='operational' and weft.subjects_visible(reader,'sales_revision',ord)
        and (with recursive chain as (
          select x.id,x.merged_into,x.assignee,x.site_id from weft.record_subjects s
            join weft.contacts x on x.company_id=s.company_id and x.id=s.subject_id
            where s.company_id=c.company_id and s.kind='sales_revision' and s.record_id=ord
          union
          select x.id,x.merged_into,x.assignee,x.site_id from chain
            join weft.contacts x on x.company_id=c.company_id and x.id=chain.merged_into
        ) select bool_or(id=c.id) and bool_and((site_id=any(weft.person_sites(reader))
          and weft.grant_covers(reader,'quote','read','{title,lines}',ord,array[site_id],assignee)) is true) from chain)))
$$;


-- Ordinary contact attachments use this field for lists, capability
-- issuance and downloads, independently of private_assets. The same field check
-- protects each subject during company_record bindAsset before proof exists.
create or replace function weft.visible_fields(
  p_person uuid,
  p_resource text,
  p_record uuid,
  p_sites uuid[],
  p_assignee uuid
) returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(distinct f order by f), '{}')
      from weft.person_bundles(p_person) b
      cross join lateral pg_catalog.unnest(b.fields) as f
     where b.resource = p_resource
       and b.operation = 'read'
       and (p_resource <> 'contact' or f <> 'files'
         or (cardinality(p_sites) > 0 and p_sites <@ weft.person_sites(p_person)))
       and weft.scope_matches(p_person, b.scope, p_resource, p_record, p_sites, p_assignee)
  $$;

-- Contact-scoped SDK records can predate record_subjects. Check the
-- context contact on issuance and reuse, including number operations.
create or replace function weft.plugin_context_rights(
  p_person uuid, p_chain text[], p_operation text, p_target uuid
) returns table (fields text[], revisions uuid[])
  language plpgsql stable set search_path = ''
  as $$
  declare
    hop text;
    plugin weft.plugins%rowtype;
    contact uuid;
    site uuid;
    assignee uuid;
  begin
    if p_operation='core.plugin.records@1' and p_target=weft.require_company() then
      fields := array['records'];
      revisions := '{}';
      foreach hop in array p_chain loop
        select p.* into plugin from weft.plugins p where p.plugin_id=hop and p.state='enabled';
        if not found or not exists(select from jsonb_array_elements(plugin.manifest#>'{data,grants}') g
          where weft.company_only(plugin.manifest,g->>'resource')) then return; end if;
        revisions := array_append(revisions,plugin.context_revision);
      end loop;
      return next;
      return;
    end if;
    if p_operation in ('core.contact.read@1', 'core.plugin.records@1') then
      contact := p_target;
    elsif p_operation = 'core.contact.created@1' then
      contact := weft.plugin_contact_created_target(p_target);
    else
      return;
    end if;
    select c.site_id, c.assignee into site, assignee from weft.contacts c
     where c.id = contact and c.merged_into is null
       and (p_operation <> 'core.plugin.records@1' or c.site_id=any(weft.person_sites(p_person)));
    if not found then return; end if;
    fields := weft.visible_fields(p_person, 'contact', contact, array[site], assignee);
    if pg_catalog.cardinality(fields) = 0 then return; end if;
    if p_operation = 'core.contact.created@1' then
      -- S14 exposes a contact's identity to a person who can read that row.
      fields := array['contact_id'];
    elsif p_operation = 'core.plugin.records@1' then
      fields := array['records'];
    else
      fields := array(select f from unnest(fields) f where f in ('name', 'phone') order by f);
    end if;

    revisions := '{}';
    foreach hop in array p_chain loop
      select p.* into plugin from weft.plugins p where p.plugin_id = hop and p.state = 'enabled';
      if not found then return; end if;
      revisions := pg_catalog.array_append(revisions, plugin.context_revision);
      if p_operation = 'core.plugin.records@1' then
        if not weft.plugin_records_declared(plugin.manifest) then return; end if;
      else
        fields := array(
          select f from unnest(fields) f
           where case when p_operation = 'core.contact.created@1'
             then weft.plugin_contact_created_declared(plugin.manifest)
             else weft.plugin_contact_read_declared(plugin.manifest, f)
           end
        );
        if pg_catalog.cardinality(fields) = 0 then return; end if;
      end if;
    end loop;
    return next;
  end
  $$;

-- Linked threads follow live contact visibility (site + assignee + notes grant).
-- Unlinked threads require a contact read grant on the viewer.
create or replace function weft.conversation_thread_visible(viewer uuid, thread_row weft.conversation_threads)
returns boolean language plpgsql stable set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  contact_row weft.contacts%rowtype;
begin
  if viewer is null then return false; end if;
  if thread_row.contact_id is null then
    return thread_row.received_by = viewer and weft.conversation_manager(viewer) and exists(
      select from weft.person_bundles(viewer) b
      where b.resource = 'contact' and b.operation = 'read' and 'name' = any(b.fields)
    );
  end if;
  select * into contact_row from weft.contacts c
    where c.company_id=tenant and c.id=weft.conversation_contact(thread_row.contact_id);
  return found and contact_row.site_id=any(weft.person_sites(viewer)) and 'notes' = any(weft.visible_fields(
    viewer, 'contact', contact_row.id, array[contact_row.site_id], contact_row.assignee
  ));
end $$;

-- Delegated reads, confirmation and undo can run without an SDK context.
create or replace function weft.assistant_private_rows(
  p_installation uuid,p_manifest jsonb,p_action text,p_version integer,p_limit integer,p_ids uuid[]
) returns table(id uuid,projection jsonb)
language plpgsql stable security definer set search_path='' as $$
declare bound record; item record;
begin
  if p_limit is null or p_limit not between 1 and 16 or cardinality(p_ids)>p_limit then return; end if;
  select * into bound from weft.assistant_plugin_read(p_installation,p_manifest,p_action,p_version,null,null);
  if not found then return; end if;
  select * into item from weft.private_read_actions()
    where installation=p_installation and action=p_action and enabled;
  if not found then return; end if;
  return query select d.id,jsonb_build_object('id',d.id)||weft.plugin_record_project(d,item.fields)
    from weft.plugin_data d join weft.contacts c on c.id=d.contact_id and c.company_id=d.company_id
    where d.company_id=weft.require_company() and d.plugin=p_installation and d.resource=item.resource
      and c.site_id=any(weft.person_sites(bound.person)) and c.merged_into is null and (p_ids is null or d.id=any(p_ids))
      and weft.grant_covers(bound.person,'contact','read','{notes}',c.id,array[c.site_id],c.assignee)
      and weft.subjects_visible(bound.person,'plugin',d.id)
      and not exists(select from weft.record_subjects s where s.company_id=d.company_id
        and s.kind='plugin' and s.record_id=d.id and s.restricted)
    order by d.id limit p_limit;
end $$;

create or replace function weft.plugin_write_plan(p_target uuid,p_input jsonb,p_review boolean) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  w record;
  person uuid := weft.require_full_person();
  c weft.contacts;
  d weft.plugin_data;
begin
  select * into w from weft.private_write_actions()
    where installation=(p_input->>'installation')::uuid and digest=p_input->>'digest'
      and revision=(p_input->>'revision')::uuid and action=p_input->>'action'
      and enabled and active and (risk<>'internal_write')=p_review;
  if not found or (select count(*) from (
    select action from weft.private_write_actions() where enabled and active
    union all select r.action from weft.private_read_actions() r join weft.plugins p on p.id=r.installation
      where r.enabled and p.state='enabled' and not p.integrity_failed
  ) t where replace(t.action,'.','_')=replace(w.action,'.','_'))<>1 then
    raise exception 'plugin unavailable' using errcode='42501';
  end if;
  select * into c from weft.contacts where id=p_target and merged_into is null
    and site_id=any(weft.person_sites(person));
  if not found or not weft.grant_covers(person,'contact','update','{notes}',p_target,array[c.site_id],c.assignee)
    or not weft.grant_covers(person,'contact','read','{notes}',p_target,array[c.site_id],c.assignee) then
    raise exception 'contact unavailable' using errcode='42501';
  end if;
  if jsonb_typeof(p_input->'label') is distinct from 'string' or octet_length(p_input->>'label') not between 1 and 256
    or jsonb_typeof(p_input->'value') is distinct from 'string' or octet_length(p_input->>'value') not between 1 and 256
    or p_input-array['installation','digest','revision','action','label','value','expectedVersion']<>'{}' then
    raise exception 'invalid fields' using errcode='22023';
  end if;
  select * into d from weft.plugin_data where plugin=w.installation and contact_id=p_target
    and resource=w.resource and record_key=w.record_key;
  if (w.op='create' and (d.id is not null or p_input?'expectedVersion')) or
     (w.op='update' and (d.id is null or to_jsonb(d.version) is distinct from p_input->'expectedVersion'
       or exists(select from weft.record_subjects where kind='plugin' and record_id=d.id))) then
    raise exception 'record unavailable or changed' using errcode='42501';
  end if;
  return to_jsonb(w)||jsonb_build_object('id',d.id,'version',d.version);
end $$;

create or replace function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
declare b jsonb; d weft.plugin_data;
begin
  if f.action_id not in ('core.plugin.record.applied','core.plugin.record.reviewed','core.plugin.record.reversed') then
    return weft.history_before_plugin_writes(p_person,f);
  end if;
  if (weft.current_proof()).credential is distinct from 'web' or f.outcome<>'succeeded' then return null; end if;
  perform weft.audit_admitted('user',p_person::text,'core.plugin.record.reversed',1,'contact',f.target_id);
  select (body#>>'{previous,0}')::jsonb into b from weft.audit_content where fact_id=f.id;
  if not found or not exists(select from weft.private_write_actions() w where w.active
    and w.installation=(b->>'installation')::uuid and w.digest=b->>'digest' and w.action=b->>'action')
    or not exists(select from weft.contacts c where c.id=f.target_id and c.merged_into is null
      and c.site_id=any(weft.person_sites(p_person))
      and weft.grant_covers(p_person,'contact','read','{notes}',c.id,array[c.site_id],c.assignee)) then return null; end if;
  select * into d from weft.plugin_data where plugin=(b->>'installation')::uuid and contact_id=f.target_id
    and resource=b->>'resource' and record_key=b->>'record_key';
  if b->>'op'='restore' then
    if d.id is not null or exists(
      select from weft.audit_content ac join weft.audit_facts af on af.id=ac.fact_id
      where af.target_id=f.target_id and af.occurred_at>=f.occurred_at
      and case when af.action_id='core.plugin.record.reversed'
        then (ac.body#>>'{previous,0}')::jsonb->>'source'=f.id::text else false end)
      then return null; end if;
  elsif d.id is distinct from (b->>'id')::uuid or d.version is distinct from (b->>'version')::integer
    or exists(select from weft.record_subjects where kind='plugin' and record_id=d.id) then return null;
  end if;
  return jsonb_build_object('source',f.action_id||'@1','action','core.plugin.record.reversed@1',
    'kind','contact','id',f.target_id,'input',jsonb_build_object('fact',f.id));
exception when insufficient_privilege then return null;
end $$;

-- Enrollment (including automatic triggers) and dispatch share this check.
-- An enrollment without a thread still needs its author's current site.
create or replace function weft.conversation_sequence_author_allowed(
  p_author uuid,
  p_contact uuid
) returns boolean language sql stable set search_path = '' as $$
  select exists (
    select from weft.contacts c
    join weft_auth.users u on u.id = p_author
    where c.company_id = weft.require_company()
      and c.id = p_contact
      and c.merged_into is null
      and c.site_id = any(weft.person_sites(p_author))
      and u.deactivated_at is null and c.assignee=p_author
      and 'notes' = any(weft.visible_fields(p_author, 'contact', c.id, array[c.site_id], c.assignee))
      and weft.grant_covers(p_author, 'contact', 'update', array['notes'], c.id, array[c.site_id], c.assignee)
  )
$$;

-- Assign only newly created sites, in the same transaction as the site.
-- Existing assignments and later removals remain explicit team decisions.
create or replace function weft.team_create_site(p_call uuid, p_site uuid, p_name text) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.site.created', 'site', p_site);
  begin
    insert into weft.sites (company_id, id, name) values (company, p_site, p_name);
    insert into weft.user_sites (company_id, user_id, site_id)
      values (company, weft.require_full_person(), p_site);
  end
  $$;
