-- SPDX-License-Identifier: AGPL-3.0-only
-- Seal the explicit eligible subset on the first successful declaration.
-- The unique index covers closed sessions too. No later batch can take over.
alter table weft.import_sessions add column consent_subjects uuid[],
  add column consent_digest bytea;
create unique index consent_roster on weft.import_sessions(company_id) where consent_subjects is not null;

drop function weft.consent_declare(uuid,uuid,text,text,uuid,bytea,text);
create function weft.consent_declare(p_subject uuid,p_plugin uuid,p_purpose text,p_reason text,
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
      and plugin=p_plugin and purpose=p_purpose) then return null; end if;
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

create function weft.consent_pending(person uuid) returns boolean language sql stable set search_path='' as $$
  select weft.rights_pending($1) or exists(select from weft.consent_receipts r
    where r.company_id=weft.require_company() and r.subject=$1 and weft.rights_pending(r.responder))
$$;
revoke all on function weft.consent_pending(uuid) from public;

create function weft.consent_live(p_token bytea,p_plugin text,p_target uuid,p_subject uuid,p_purpose text)
returns text language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); ctx weft.plugin_contexts;
begin
  ctx:=weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp());
  if ctx.id is null or cardinality(ctx.plugin_chain)<>1 then return null; end if;
  return (select weft.consent_status(c.id,p,p_purpose)
    from weft.plugins p join weft.contacts c on c.company_id=p.company_id
    where p.company_id=weft.require_company() and p.plugin_id=p_plugin and p.state='enabled'
      and p.manifest->'data'->'consentRequests' ? p_purpose
      and not weft.consent_pending(c.id) and c.id=p_subject and c.merged_into is null and c.erased_at is null and weft.company_contact_allowed(viewer,c,true,false));
end $$;

revoke all on function weft.consent_live(bytea,text,uuid,uuid,text) from public;
grant execute on function weft.consent_live(bytea,text,uuid,uuid,text) to weft_business;

-- A historical installation reference never becomes a proof binding.
alter table weft.private_assets add column history_plugin uuid, add column history_viewer uuid;
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.asset.declared_read',1,'contact','{}',null,'contact','read','{files}',false);

create function weft.history_status(subject uuid,installation uuid,purpose text)
returns text language sql stable set search_path='' as $$
  select weft.consent_status($1,p,$3) from weft.plugins p
    where p.company_id=weft.require_company() and p.id=$2 and p.state='enabled'
      and p.manifest->'data'->'consentRequests'->$3->'internalDeclaration'='true'
      and not weft.consent_pending($1)
$$;
revoke all on function weft.history_status(uuid,uuid,text) from public;

create or replace function weft.import_original(p_adapter text,p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_row jsonb,p_bytes bytea) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  author uuid;
  instant timestamptz;
  evidence jsonb := p_row->'consent';
  binding jsonb;
  links jsonb := '{}';
  subject uuid;
  item uuid := gen_random_uuid();
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  fingerprint_bytes bytea;
  receipt uuid;
begin
  perform weft.require_web_credential();
  fingerprint_bytes := sha256(p_bytes);
  if (octet_length(p_bytes)>0) is not true
     or encode(fingerprint_bytes,'hex') is distinct from p_row->>'sha256' then
    raise exception 'invalid asset import' using errcode='22023';
  end if;
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,p_adapter,p_batch_key);
  author := (p_row->>'authorId')::uuid;
  instant := (p_row->>'createdAt')::timestamptz;
  if p_batch_key is distinct from sess.batch_key or sess.adapter_version <> 1
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true then
    raise exception 'invalid asset import' using errcode='22023';
  end if;
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind='asset' and prior.fingerprint=digest and prior.transform_version=1 then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id);
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
  if octet_length(p_bytes)>coalesce((select max_bytes from weft.asset_import_limits
    where company_id=tenant),67108864) then
    raise exception 'file_too_big' using errcode='22023';
  end if;
  perform weft.disk_admits('upload');
  perform weft.bind_subjects('asset',item,null,jsonb_build_object(
    'origin','asset','subjects',p_row->'subjects','label',p_row->>'purpose'),true);
  -- The import session authorizes the write. Assignment and file access
  -- remain mandatory on every read, including for the importing owner.
  if evidence ? 'historyPlugin' then
    if p_adapter is distinct from 'private_assets' then raise exception 'invalid asset consent'; end if;
    if (p_row->>'purpose'='consent' and jsonb_typeof(evidence->'purpose')='string') is not true
      or (select bool_and((weft.history_status(subject_id,(evidence->>'historyPlugin')::uuid,
          evidence->>'purpose') in ('yes','declared')) is true)
        from weft.record_subjects where company_id=tenant and kind='asset' and record_id=item
          and ended_at is null) is not true then
      raise exception 'invalid asset consent' using errcode='22023';
    end if;
  elsif evidence is not null then
    if (p_row->>'purpose'='consent' and jsonb_typeof(evidence->'purpose')='string') is not true then
      raise exception 'invalid asset consent' using errcode='22023';
    end if;
    select jsonb_build_object('proof',d.id,'proofVersion',d.version,'state',st.id,'version',st.version)
      into binding from weft.plugin_company_records st
      join weft.plugins p on p.company_id=st.company_id and p.id=st.plugin
      join weft.plugin_company_records d on d.company_id=st.company_id and d.plugin=p.id
      where st.company_id=tenant and st.id=(evidence->>'state')::uuid and d.id=(evidence->>'proof')::uuid
        and to_jsonb(st.version)=evidence->'version' and to_jsonb(d.version)=evidence->'proofVersion'
        and weft.company_declared(p.manifest,st.resource,'update',array['value'])
        and weft.company_declared(p.manifest,d.resource,'read',array['version']);
    if not found then raise exception 'invalid asset consent' using errcode='22023'; end if;
    for subject in select subject_id from weft.record_subjects
      where company_id=tenant and kind='asset' and record_id=item and ended_at is null
    loop
      if weft.valid_evidence(subject,evidence->>'purpose',binding) is not true or
        not exists(select from weft.contacts where company_id=tenant and id=subject and merged_into is null)
        then raise exception 'invalid asset consent' using errcode='22023'; end if;
      links := links || jsonb_build_object(subject::text,binding);
    end loop;
    if links='{}' then raise exception 'invalid asset consent' using errcode='22023'; end if;
  end if;
  insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,bindings,history_plugin)
    values(tenant,item,p_row->>'purpose',p_row->>'mediaType',p_row->>'displayName',p_bytes,fingerprint_bytes,
      evidence->>'purpose',links,(evidence->>'historyPlugin')::uuid);
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,1,digest,'asset',item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
exception when data_exception or integrity_constraint_violation then
  if sqlerrm in ('file_too_big','invalid asset consent') then raise; end if;
  raise exception 'invalid asset import' using errcode='22023';
end $$;

-- Only web discovery, the core viewer and authenticated downloads use this.
-- Keep asset_visible strict for connectors, messages and data exports.
create function weft.internal_asset(item uuid) returns boolean
language plpgsql volatile set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); allowed boolean;
begin
  if weft.asset_visible(item) then return true; end if;
  select bool_and((s.ended_at is null and c.site_id=any(weft.person_sites(viewer))
      and c.assignee=viewer and c.merged_into is null and c.erased_at is null
      and 'files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
      and h.status in ('yes','declared')) is true)
    into allowed
    from weft.private_assets a join weft.record_subjects s on s.company_id=a.company_id and s.record_id=a.id
    left join weft.contacts c on c.company_id=s.company_id and c.id=s.subject_id
    cross join lateral (select weft.history_status(c.id,a.history_plugin,a.consent_purpose) status) h
    where a.company_id=weft.require_company() and a.id=item and a.revoked_at is null and s.kind='asset'
      and a.purpose='consent' and a.history_plugin is not null
      and not exists(select from weft.conversation_attachments where company_id=a.company_id and id=item);
  return allowed is true;
end $$;
revoke all on function weft.internal_asset(uuid) from public;
-- Exactly one declared-read fact per successful opening, including joint files.
create function weft.trace_original(item uuid,download boolean) returns void
language plpgsql set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); subject uuid; fact uuid:=gen_random_uuid();
begin
  select s.subject_id into subject from weft.private_assets a join weft.record_subjects s
    on s.company_id=a.company_id and s.kind='asset' and s.record_id=a.id
    where a.company_id=weft.require_company() and a.id=item and a.history_plugin is not null
      and weft.history_status(s.subject_id,a.history_plugin,a.consent_purpose)='declared'
    order by s.subject_id limit 1;
  if found then
    perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.asset.declared_read',1,'contact',subject,'asset',30);
    perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.asset.declared_read',1,'contact',subject,null);
    perform weft.close_attempt_row(fact);
  elsif download then perform weft.asset_trace(item,'downloaded');
  end if;
end $$;
revoke all on function weft.trace_original(uuid,boolean) from public;

create or replace function weft.contact_private_assets(p_contact uuid)
returns table(id uuid, display_name text, media_type text, byte_size integer)
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
begin
  perform weft.require_web_credential();
  if p_contact is null then return; end if;
  return query
    select a.id, a.display_name, a.media_type, octet_length(a.original)
      from weft.private_assets a
      join weft.record_subjects s
        on s.company_id = a.company_id
       and s.record_id = a.id
       and s.kind = 'asset'
       and s.ended_at is null
     where a.company_id = tenant
       and s.subject_id = p_contact
       and a.revoked_at is null
       and weft.internal_asset(a.id) is true
     order by coalesce((select max(i.original_created_at) from weft.import_records i
       where i.company_id=a.company_id and i.target_kind='asset' and i.target_id=a.id),a.received_at) desc nulls last,a.id;
end $$;
create or replace function weft.asset_view_chunk(p_asset uuid, p_contact uuid, p_offset integer)
returns table(display_name text, media_type text, byte_size integer, chunk bytea)
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_asset is null or weft.internal_asset(p_asset) is not true then return; end if;
  return query
    select a.display_name,
           a.media_type,
           octet_length(a.original),
           substr(a.original, coalesce(p_offset, 0) + 1, 65536)
      from weft.private_assets a
     where a.company_id = weft.require_company()
       and a.id = p_asset
       and exists (
         select 1 from weft.record_subjects s
          where s.company_id = a.company_id and s.kind = 'asset'
            and s.record_id = a.id and s.subject_id = p_contact and s.ended_at is null
       )
       and a.revoked_at is null
       and coalesce(p_offset, 0) between 0 and octet_length(a.original) - 1
       and (p_offset is not null or sha256(a.original) = a.fingerprint);
  if found and p_offset is null then perform weft.trace_original(p_asset,false); end if;
end $$;
create or replace function weft.asset_link(p_asset uuid,p_hash bytea,p_seconds integer) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  if p_hash is null or (p_seconds between 1 and 604800) is not true
    or weft.internal_asset(p_asset) is not true then return false; end if;
  update weft.private_assets set history_viewer=case when history_plugin is not null then weft.require_web_credential() end,link_hash=p_hash,expires_at=clock_timestamp()+make_interval(secs=>p_seconds)
    where company_id=weft.require_company() and id=p_asset and revoked_at is null;

  if found then
    perform weft.asset_trace(p_asset,'linked');
    return true;
  end if;
  return false;
end $$;
create or replace function weft.asset_authorized(p_asset uuid,p_hash bytea) returns boolean
language sql volatile security definer set search_path='' as $$
  select exists(select from weft.private_assets a where a.company_id=weft.require_company()
    and a.id=p_asset and (a.history_plugin is null or a.history_viewer=weft.require_web_credential()) and a.link_hash=p_hash and a.expires_at>clock_timestamp() and weft.internal_asset(a.id))
$$;
create or replace function weft.asset_download(p_asset uuid,p_hash bytea)
returns table(display_name text,media_type text,original bytea,fingerprint bytea)
language plpgsql volatile security definer set search_path = '' as $$
begin
  if weft.asset_authorized(p_asset,p_hash) is not true then return; end if;
  return query select a.display_name,a.media_type,a.original,a.fingerprint from weft.private_assets a
    where a.company_id=weft.require_company() and a.id=p_asset and a.revoked_at is null
      and a.link_hash=p_hash and a.expires_at>clock_timestamp();
  if found then
    perform weft.trace_original(p_asset,true);
  end if;
end $$;

create or replace function weft.asset_chunk(p_asset uuid,p_hash bytea,p_offset integer)
returns table(display_name text,media_type text,byte_size integer,chunk bytea)
language plpgsql volatile security definer set search_path='' as $$
begin
  if weft.asset_authorized(p_asset,p_hash) is not true then return; end if;
  return query select a.display_name,a.media_type,octet_length(a.original),
    substr(a.original,coalesce(p_offset,0)+1,65536) from weft.private_assets a
    where a.company_id=weft.require_company() and a.id=p_asset and a.link_hash=p_hash
      and a.revoked_at is null and a.expires_at>clock_timestamp()
      and coalesce(p_offset,0) between 0 and octet_length(a.original)-1
      and (p_offset is not null or sha256(a.original)=a.fingerprint);
  if found and p_offset is null then
    perform weft.trace_original(p_asset,true);
  end if;
end $$;

-- Only the web projection carries original names. The SDK returns status alone.
create or replace function weft.consent_options(p_subject uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare viewer uuid := weft.require_web_credential();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('plugin',p.id,'pluginId',p.plugin_id,
    'purpose',k,'question',q#>>'{self,question}','guardian',q ? 'guardian' and weft.consent_manager(viewer),
    'status',weft.consent_status(c.id,p,k),
    'originals',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.display_name) order by a.id)
      from weft.record_subjects l join weft.private_assets a on a.company_id=l.company_id and a.id=l.record_id
      where l.company_id=c.company_id and l.kind='asset' and l.subject_id=c.id and l.ended_at is null
        and a.history_plugin=p.id and a.consent_purpose=k and weft.internal_asset(a.id)), '[]'::jsonb),
    'receipt',(select jsonb_build_object('id',r.id,'proof',r.proof,'state',r.state,'sha256',encode(r.digest,'hex'))
      from weft.consent_receipts r join weft.plugin_company_records s on s.company_id=r.company_id and s.id=r.state
      where r.company_id=p.company_id and s.plugin=p.id and r.subject=c.id
        and weft.valid_evidence(c.id,k,jsonb_build_object('state',s.id,'version',1,'proof',r.proof,'proofVersion',1))
      limit 1),'writable',weft.company_contact_allowed(viewer,c,true,true)))
    from weft.contacts c join weft.plugins p on p.company_id=c.company_id and p.state='enabled'
    cross join lateral jsonb_each(p.manifest#>'{data,consentRequests}') as request(k,q)
    where c.company_id=weft.require_company() and c.id=p_subject and c.merged_into is null and c.erased_at is null and c.kind='person' and not weft.consent_pending(c.id)
      and (weft.company_contact_allowed(viewer,c,true,false) or
        (weft.audit_search_owner() and weft.company_contact_allowed(viewer,c,false,false)) or
        exists(select from weft.consent_receipts r join weft.plugin_company_records d on d.id=r.proof
          where r.company_id=p.company_id and d.plugin=p.id and r.subject=c.id and d.label=k
            and weft.company_link(viewer,r.proof,false) is not null))), '[]');
end $$;

-- The host cannot yet fulfil a promise of purpose-specific erasure.
-- Reject explicit requests and common affirmative wording, including on
-- previously installed cards and tickets. Do not block disabling a plugin.
create function weft.consent_copy_issue(card jsonb) returns text
language plpgsql immutable set search_path='' as $$
declare variant text; field text; content text;
begin
  if card ? 'eraseOnDecline' and card->'eraseOnDecline' is distinct from 'false'::jsonb then
    return 'Automatic erasure on refusal is not available';
  end if;
  foreach variant in array array['self','declared','renew','parent','soleParent','guardian'] loop
    for field,content in select key,value from jsonb_each_text(card->variant) loop
      if (field in ('decline','no') and content ~* 'cancellazion') or content ~* '(cancelliamo|cancelleremo|eliminiamo|elimineremo|rimuoviamo|rimuoveremo|verranno cancellat|saranno cancellat|vengono cancellat|we[''’]ll (delet|eras|remov)|data (is|are) (delet|eras|remov)|will (be )?(delet|eras|remov)|we (delet|eras|remov))' then
        return 'Automatic erasure on refusal is not available';
      end if;
      if content ~ '[{}]' and (variant not in ('parent','soleParent','guardian') or field<>'question'
          or content !~ '^[^{}]*[{]givenName[}][^{}]*$') then
        return 'Use {givenName} once in a parent or guardian question only';
      end if;
    end loop;
  end loop;
  return null;
end $$;
revoke all on function weft.consent_copy_issue(jsonb) from public;

-- Freeze the proof classification when refusing. For pre-upgrade refusals
-- without a snapshot we can only use surviving historical links.
alter table weft.consent_refusals add column had_proof boolean;

-- Preserve the existing request locks, token and proof transaction.
do $migration$
declare patch record; definition text;
begin
  for patch in select * from (values
    ('consent_internal',$old$and c.id=p_subject and c.merged_into is null$old$,
      $new$and not weft.consent_pending(c.id) and c.id=p_subject and c.merged_into is null$new$),
    ('consent_issue',$old$weft.rights_pending(p_subject)$old$,
      $new$weft.consent_pending(p_subject)$new$),
    ('consent_answer',$old$weft.rights_pending(r.subject)$old$,
      $new$weft.consent_pending(r.subject)$new$),
    ('consent_answer',$old$decided_at=excluded.decided_at;$old$,
      $new$decided_at=excluded.decided_at;
    update weft.consent_refusals set had_proof=weft.consent_status(r.subject,p,r.purpose)='revoked'
      where company_id=tenant and subject=r.subject and plugin=p.id and purpose=r.purpose and had_proof is null;$new$),
    ('consent_pin',$old$    insert into weft.consent_versions$old$,
      $new$    if weft.consent_copy_issue(r.value) is not null and
        (tg_op='INSERT' or new.manifest is distinct from old.manifest or new.state='enabled') then
      raise exception '%',weft.consent_copy_issue(r.value);
    end if;
    insert into weft.consent_versions$new$),
    ('consent_issue',$old$  if p_role in ('parent','soleParent') and p_channel<>'message' then$old$,
      $new$  if weft.consent_copy_issue(p.manifest->'data'->'consentRequests'->p_purpose) is not null then return null; end if;
  if p_channel='message' and strpos(p.manifest->'data'->'consentRequests'->p_purpose->p_role->>'question','{givenName}')>0
    then return null; end if;
  if p_channel<>'message' and (p_role in ('parent','soleParent') or (p_role='guardian' and
    strpos(p.manifest->'data'->'consentRequests'->p_purpose->p_role->>'question','{givenName}')>0)) then$new$),
    ('consent_answer',$old$  select case when r.role in ('parent','soleParent') and r.channel<>'message'$old$,
      $new$  q:=p.manifest->'data'->'consentRequests'->r.purpose;
  if weft.consent_copy_issue(q) is not null then return null; end if;
  select case when r.channel<>'message' and (r.role in ('parent','soleParent')
    or (r.role='guardian' and strpos(q->r.role->>'question','{givenName}')>0))$new$),
    ('consent_answer',$old$  if given is not null then$old$,
      $new$  if strpos(copy->>'question','{givenName}')>0 then
    if given is null then return null; end if;
    copy:=jsonb_set(copy,'{question}',to_jsonb(replace(copy->>'question','{givenName}',given)));
  elsif given is not null then$new$),
    ('consent_answer',$old$jsonb_build_object('confirmation',$old$,
      $new$jsonb_build_object('choiceDate',weft.tax_company_date(instant),'confirmation',$new$)
  ) changes(fn,needle,replacement) loop
    select pg_get_functiondef(p.oid) into strict definition from pg_proc p
      where p.pronamespace='weft'::regnamespace and p.proname=patch.fn;
    if strpos(definition,patch.needle)=0 then raise exception 'Missing consent guard in %',patch.fn; end if;
    execute replace(definition,patch.needle,patch.replacement);
  end loop;
end $migration$;

-- A refusal always wins. Distinguish withdrawal of proven consent from a
-- refusal with no earlier proof. Never use historical evidence to grant access.
create or replace function weft.consent_status(c uuid,p weft.plugins,k text)
returns text language plpgsql stable set search_path='' as $$
declare e jsonb := p.manifest#>'{data,consentEvidence}'; f jsonb := e->'fields'; status text;
  refused boolean; prior_proof boolean;
begin
  select had_proof into prior_proof from weft.consent_refusals
    where company_id=p.company_id and plugin=p.id and subject=c and purpose=k;
  refused:=found;
  if prior_proof is not null then return case when prior_proof then 'revoked' else 'no' end; end if;
  select case
    when not refused and bool_or(weft.valid_evidence(c,k,jsonb_build_object('state',s.id,'version',s.version,
        'proof',d.id,'proofVersion',d.version))) then 'yes'
    when not refused and bool_or(r.majority<=weft.tax_company_date(statement_timestamp()) and s.version=1) then 'renew'
    when refused or bool_or(s.value->(f->>'revoked')='true' or s.value->>(f->>'revokedAt') is not null)
      then case when bool_or((r.subject=c and r.proof=d.id) or exists(
        select from weft.record_subjects proof where proof.company_id=s.company_id and proof.kind='plugin'
          and proof.record_id=d.id and proof.subject_id=c)) then 'revoked' else 'no' end
    end into status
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
