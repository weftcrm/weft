-- SPDX-License-Identifier: AGPL-3.0-only
-- Historical originals are private assets. The live attachment_file_id FK
-- points at ordinary files and must never serve these bytes.
alter table weft.conversation_messages drop constraint conversation_messages_body_check;
alter table weft.conversation_messages add constraint conversation_messages_body_check
  check (length(body)<=10000 and (imported or length(body)>0));

create table weft.conversation_attachments (
  company_id uuid not null,
  message_id uuid not null,
  position integer not null check (position>0),
  -- Each private original belongs to exactly one message.
  id uuid not null,
  primary key (company_id,message_id,position),
  unique (company_id,id),
  foreign key (company_id,message_id) references weft.conversation_messages(company_id,id),
  foreign key (company_id,id) references weft.private_assets(company_id,id)
);
alter table weft.conversation_attachments enable row level security;
alter table weft.conversation_attachments force row level security;
create policy conversation_attachments_tenant on weft.conversation_attachments
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

create function weft.conversation_message_visible(viewer uuid,contact uuid,message uuid)
returns boolean language sql stable set search_path='' as $$
  select contact is null or (
    exists(select from weft.record_subjects rs where rs.company_id=weft.require_company()
      and rs.kind='conversation_message' and rs.record_id=message and rs.ended_at is null)
    and weft.subjects_visible(viewer,'conversation_message',message,false))
$$;
revoke all on function weft.conversation_message_visible(uuid,uuid,uuid) from public;

create or replace function weft.asset_visible(p_asset uuid) returns boolean
language plpgsql stable set search_path='' as $$
declare viewer uuid := weft.require_web_credential();
begin
  if exists (
    select from weft.conversation_attachments x
    join weft.conversation_messages m on (m.company_id,m.id)=(x.company_id,x.message_id)
    join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
    where x.company_id=weft.require_company() and x.id=p_asset
      and (weft.conversations_enabled() and weft.conversation_thread_visible(viewer,t)
        and weft.conversation_message_visible(viewer,t.contact_id,m.id)) is not true
  ) then return false; end if;
  return (select bool_and((c.site_id=any(weft.person_sites(viewer)) and c.assignee=viewer and c.merged_into is null
      and ('files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)))
      and (a.purpose='operational' or weft.valid_evidence(c.id,a.consent_purpose,a.bindings->c.id::text))) is true) is true
    from weft.private_assets a join weft.record_subjects s on s.company_id=a.company_id and s.record_id=a.id
    join weft.contacts c on c.company_id=s.company_id and c.id=s.subject_id
    where a.company_id=weft.require_company() and a.id=p_asset and a.revoked_at is null and s.kind='asset');
end $$;

create or replace function weft.conversation_thread_read(p_thread_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  t weft.conversation_threads%rowtype;
  ch weft.conversation_channels%rowtype;
  contact_name text;
  msgs jsonb;
  hidden_count integer;
  dup_notice jsonb := null;
begin
  if not weft.conversations_enabled() then return null; end if;
  select * into t from weft.conversation_threads
    where company_id = tenant and id = p_thread_id;
  if not found or weft.conversation_thread_visible(viewer, t) is not true then
    return null;
  end if;
  select * into ch from weft.conversation_channels
    where company_id = tenant and id = t.channel_id;
  t.contact_id := weft.conversation_contact(t.contact_id);
  if t.contact_id is not null then
    select case when 'name' = any(weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee))
      then c.name else null end into contact_name
    from weft.contacts c
    where c.company_id = tenant and c.id = t.contact_id;
  else
    contact_name := t.peer_name;
    -- Minimal cross-site duplicate check for unlinked inbound threads.
    select jsonb_build_object(
      'exists', true,
      'siteName', d.site_label,
      'assigneeName', d.assignee_display_name
    ) into dup_notice
    from weft.contact_duplicate_check(t.peer_name, t.peer_address, t.peer_phone) d
    where d.seen = false and not d.limited
    limit 1;
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', m.id,
      'direction', m.direction,
      'authorId', m.author_id,
      'externalId', m.external_id,
      'clientKey', m.client_key,
      'deliveryStatus', m.delivery_status,
      'body', m.body,
      'attachments', coalesce((
        select jsonb_agg(jsonb_build_object('id',a.id,'displayName',a.display_name) order by x.position)
        from weft.conversation_attachments x join weft.private_assets a
          on (a.company_id,a.id)=(x.company_id,x.id)
        where x.company_id=tenant and x.message_id=m.id and weft.asset_visible(a.id)
      ),'[]'::jsonb),
      'attachmentFileId', m.attachment_file_id,
      'origin', m.origin,
      'label', m.label,
      'restricted', m.restricted,
      'imported', m.imported,
      'sentAt', to_char(m.sent_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ) order by m.sent_at asc, m.id asc
  ), '[]'::jsonb) into msgs
  from weft.conversation_messages m
  where m.company_id = tenant
    and m.thread_id = t.id
    and weft.conversation_message_visible(viewer,t.contact_id,m.id);

  select count(*)::integer - jsonb_array_length(msgs) into hidden_count
  from weft.conversation_messages m
  where m.company_id=tenant and m.thread_id=t.id;

  -- Mark viewer's text-free alert read when opening the thread.
  update weft.conversation_alerts
    set read_at = clock_timestamp()
    where company_id = tenant and recipient_id = viewer and thread_id = t.id and read_at is null;

  return jsonb_build_object(
    'id', t.id,
    'channelKind', ch.kind,
    'lineKey', ch.line_key,
    'channelLabel', ch.label,
    'contactId', t.contact_id,
    'contactName', contact_name,
    'subject', case when hidden_count=0 then t.subject end,
    'state', t.state,
    'awaitingReply', t.awaiting_reply,
    'lastMessageAt', to_char(t.last_message_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'messages', msgs,
    'hiddenRestrictedCount', hidden_count,
    'crossSiteDuplicate', dup_notice
  );
end $$;
-- One session per tenant. Both adapters share the original writer, but
-- only the enclosing definer can choose which session kind it requires.
create function weft.import_original(p_adapter text,p_session uuid,p_token_hash bytea,p_batch_key text,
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
  if evidence is not null then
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
  insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,bindings)
    values(tenant,item,p_row->>'purpose',p_row->>'mediaType',p_row->>'displayName',p_bytes,fingerprint_bytes,
      evidence->>'purpose',links);
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,1,digest,'asset',item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
exception when data_exception or integrity_constraint_violation then
  if sqlerrm in ('file_too_big','invalid asset consent') then raise; end if;
  raise exception 'invalid asset import' using errcode='22023';
end $$;

revoke all on function weft.import_original(text,uuid,bytea,text,text,text,jsonb,bytea) from public;
create or replace function weft.import_asset(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_row jsonb,p_bytes bytea) returns jsonb
language sql volatile security definer set search_path='' as $$
  select weft.import_original('private_assets',$1,$2,$3,$4,$5,$6,$7)
$$;

-- Binary originals arrive in separate statements on the same connection.
-- An incomplete batch must not publish standalone assets, even on direct SQL.
create function weft.require_conversation_attachment() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.company_id is distinct from weft.require_company() then
    raise exception 'invalid attachment tenant' using errcode='42501';
  end if;
  if exists(select from weft.import_sessions s where s.company_id=new.company_id
      and s.id=new.session_id and s.adapter_kind='conversations')
    and not exists(select from weft.conversation_attachments a
      where a.company_id=new.company_id and a.id=new.target_id) then
    raise exception 'unlinked conversation attachment' using errcode='23514';
  end if;
  return null;
end $$;
revoke all on function weft.require_conversation_attachment() from public;
create constraint trigger conversation_attachment_required after insert on weft.import_records
  deferrable initially deferred for each row when (new.target_kind='asset')
  execute function weft.require_conversation_attachment();

create function weft.import_conversation_attachment(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_row jsonb,p_bytes bytea) returns jsonb
language sql volatile security definer set search_path='' as $$
  select weft.import_original('conversations',$1,$2,$3,$4,$5,$6,$7)
$$;
revoke all on function weft.import_conversation_attachment(uuid,bytea,text,text,text,jsonb,bytea) from public;
grant execute on function weft.import_conversation_attachment(uuid,bytea,text,text,text,jsonb,bytea) to weft_business;

create or replace function weft.import_conversation(
  p_session uuid,
  p_token_hash bytea,
  p_batch_key text,
  p_source_table text,
  p_source_key text,
  p_row jsonb
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  digest bytea := sha256(convert_to(p_row::text, 'UTF8'));
  kind_val text := p_row->>'channelKind';
  line_val text := lower(btrim(coalesce(p_row->>'lineKey', '')));
  line_label text := coalesce(nullif(btrim(p_row->>'channelLabel'), ''), initcap(replace(line_val, '_', ' ')));
  ext_thread text := nullif(btrim(p_row->>'externalThreadId'), '');
  ext_msg text := nullif(btrim(p_row->>'externalId'), '');
  dir_val text := p_row->>'direction';
  status_val text := coalesce(p_row->>'deliveryStatus', case when dir_val = 'inbound' then 'received' else 'sent' end);
  state_val text := coalesce(p_row->>'threadState', 'archived');
  body_val text := p_row->>'body';
  contact_val uuid := (p_row->>'contactId')::uuid;
  author_val uuid := (p_row->>'authorId')::uuid;
  sent_val timestamptz := (p_row->>'sentAt')::timestamptz;
  origin_val text := coalesce(nullif(lower(btrim(p_row->>'origin')), ''), case when kind_val = 'email' then 'email' else 'whatsapp' end);
  label_val text := coalesce(nullif(lower(btrim(p_row->>'label')), ''), 'uncertain');
  is_restricted boolean;
  v_channel_id uuid;
  v_thread_id uuid;
  v_msg_id uuid;
  receipt uuid;
  attachments jsonb := coalesce(p_row->'attachments','[]'::jsonb);
  attachment jsonb;
  original_id uuid;
  pos integer := 0;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session, p_token_hash, 'conversations', p_batch_key);
  if jsonb_typeof(attachments)<>'array' then
    raise exception 'missing conversation attachment' using errcode='22023';
  end if;
  if p_batch_key is null or sess.adapter_version <> 1
    or kind_val not in ('email','whatsapp_business','whatsapp_web','simulated')
    or line_val !~ '^[a-z][a-z0-9_-]{0,63}$'
    or dir_val not in ('inbound','outbound')
    or status_val not in ('received','queued','sent','delivered','read','failed','uncertain')
    or state_val not in ('open','closed','archived')
    or jsonb_typeof(p_row->'body') is distinct from 'string' or length(body_val)>10000
    or sent_val is null or not isfinite(sent_val)
    or (author_val is not null and weft.import_person_in_company(tenant, author_val, null) is not true) then
    raise exception 'invalid historical conversation row' using errcode = '22023';
  end if;

  select * into prior from weft.import_records r
    where r.company_id = tenant
      and r.source = sess.source
      and r.source_table = p_source_table
      and r.source_key = p_source_key
    for update;
  if found then
    if prior.target_kind = 'conversation_message' and prior.fingerprint = digest and prior.transform_version = 1 then
      return jsonb_build_object('outcome', 'skipped', 'targetId', prior.target_id, 'receiptId', prior.id);
    end if;
    return jsonb_build_object('outcome', 'conflict');
  end if;

  -- Prior versions accepted whitespace-only bodies. Preserve exact replays.
  if coalesce(body_val,'') ~ '^[[:space:]]*$' and attachments='[]' then
    raise exception 'message requires text or attachments' using errcode='22023';
  end if;

  is_restricted := label_val <> 'operational'
    or origin_val not in ('email','whatsapp','chat','note','activity','transcript','memory','record','plugin');

  insert into weft.conversation_channels(company_id, kind, line_key, label, active)
  values (tenant, kind_val, line_val, line_label, true)
  on conflict (company_id, kind, line_key)
  do update set label = weft.conversation_channels.label
  returning id into v_channel_id;

  if exists(select from weft.conversation_messages m where m.company_id=tenant
    and m.channel_id=v_channel_id and m.external_id=ext_msg) then
    return '{"outcome":"conflict"}';
  end if;
  if ext_thread is not null then
    select t.id into v_thread_id from weft.conversation_threads t
      where t.company_id = tenant and t.channel_id = v_channel_id and t.external_thread_id = ext_thread;
    if found and exists(select from weft.conversation_threads t where t.company_id=tenant and t.id=v_thread_id
        and t.contact_id is distinct from contact_val) then
      return '{"outcome":"conflict"}';
    end if;
  end if;

  if v_thread_id is null then
    insert into weft.conversation_threads(
      company_id, channel_id, contact_id, external_thread_id,
      peer_name, peer_address, peer_phone, subject, state,
      awaiting_reply, last_message_at, created_at,
      archived_at
    ) values (
      tenant, v_channel_id, contact_val, ext_thread,
      p_row->>'peerName', p_row->>'peerAddress', p_row->>'peerPhone', p_row->>'subject', state_val,
      false, sent_val, sent_val,
      case when state_val = 'archived' then sent_val else null end
    ) returning id into v_thread_id;
  else
    update weft.conversation_threads
      set last_message_at = greatest(last_message_at, sent_val)
      where company_id = tenant and id = v_thread_id;
  end if;

  insert into weft.conversation_messages(
    company_id, channel_id, thread_id, direction, author_id, external_id, delivery_status,
    body, origin, label, restricted, imported, sent_at, created_at
  ) values (
    tenant, v_channel_id, v_thread_id, dir_val, author_val, ext_msg, status_val,
    body_val, origin_val, label_val, is_restricted, true, sent_val, sent_val
  ) returning id into v_msg_id;

  if contact_val is not null then
    perform weft.bind_subjects(
      'conversation_message',
      v_msg_id,
      contact_val,
      jsonb_build_object('origin', origin_val, 'label', label_val, 'subjects', jsonb_build_array(contact_val)),
      true
    );
  end if;

  for attachment in select value from jsonb_array_elements(attachments) loop
    pos := pos + 1;
    select r.target_id into original_id from weft.import_records r
      where r.company_id=tenant and r.source=sess.source and r.session_id=sess.id
        and r.source_table=attachment->>'sourceTable' and r.source_key=attachment->>'sourceKey'
        and r.target_kind='asset' and r.transform_version=1
        and r.fingerprint=sha256(convert_to((attachment->'row')::text,'UTF8'));
    if not found or exists(select from weft.conversation_attachments a
        where a.company_id=tenant and a.id=original_id) then
      raise exception 'attachment source conflict' using errcode='P1098';
    end if;
    insert into weft.conversation_attachments(company_id,message_id,position,id)
      values(tenant,v_msg_id,pos,original_id);
  end loop;

  insert into weft.import_records(
    company_id, session_id, source, source_table, source_key,
    transform_version, fingerprint, target_kind, target_id, outcome,
    batch_key, original_author, original_created_at
  ) values (
    tenant, sess.id, sess.source, p_source_table, p_source_key,
    1, digest, 'conversation_message', v_msg_id, 'applied',
    sess.batch_key, author_val, sent_val
  ) returning id into receipt;

  return jsonb_build_object(
    'outcome', 'applied',
    'targetId', v_msg_id,
    'threadId', v_thread_id,
    'receiptId', receipt
  );
end $$;
