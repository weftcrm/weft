-- SPDX-License-Identifier: AGPL-3.0-only
-- What was made from a confirmed sheet asks for the access of that sheet: the supplier
-- PDF among a contact's files, the facts of its history, the documents of a quote.
create function weft.sheets_open(viewer uuid, anchor uuid, people uuid[], sheets uuid[]) returns boolean
language sql stable set search_path='' as $$
  select not exists(select from unnest(people) x where weft.flow_person_ok(viewer,anchor,x) is not true
      or exists(select from unnest(weft.document_contact_family(x)) t where weft.rights_pending(t)))
    and (weft.record_web_owner(viewer) or (cardinality(sheets)>0 and not exists(select from weft.plugin_sheets h
      where h.company_id=weft.require_company() and h.id=any(sheets) and h.target->>'access'='owner')))
$$;

-- A supplier link names a line. Its sheet is one of the same plugin version, and the
-- current sheet of the line counts too, as for the original of an order document.
create function weft.share_open(viewer uuid, s weft.quote_shares) returns boolean
language sql stable set search_path='' as $$
  select s.line_id is null or weft.sheets_open(viewer,
    (select contact_id from weft.quotes where company_id=s.company_id and id=s.quote_id),s.participants,
    array(select h.id from weft.plugin_sheets h where h.company_id=s.company_id
      and h.target->>'quote'=s.quote_id::text and h.target->>'line'=s.line_id::text
      and (h.generation=s.generation or h.purchase_current)))
$$;

-- The history of a sheet and of its PDF. The owner reads every fact. A fact that does not
-- say which sheet or file it is about, because it is older or its details expired, is the
-- owner's only.
create function weft.fact_source_open(viewer uuid, f weft.audit_facts) returns boolean
language plpgsql stable set search_path='' as $$
declare body jsonb; h weft.plugin_sheets; ids text[];
begin
  if f.action_id not in ('core.plugin.record.created','core.plugin.number.assigned','core.asset.linked',
      'core.asset.downloaded','core.asset.revoked','core.quote.share_issued','core.quote.share_revoked')
    or weft.record_web_owner(viewer) then return true; end if;
  select a.body into body from weft.audit_content a where a.company_id=f.company_id and a.fact_id=f.id;
  if body is null then return false; end if;
  if f.action_id like 'core.plugin.%' then
    select * into h from weft.plugin_sheets where company_id=f.company_id and id=(body->>'record_id')::uuid;
    if found then return weft.sheets_open(viewer,h.subject_id,array[h.subject_id],array[h.id]) is true; end if;
    -- An ordinary record of the plugin has its own rules.
    return not body ? 'record_id'
      or exists(select from weft.plugin_data where company_id=f.company_id and id=(body->>'record_id')::uuid)
      or exists(select from weft.plugin_company_records where company_id=f.company_id and id=(body->>'record_id')::uuid);
  end if;
  if f.action_id like 'core.asset.%' then
    if body->>'share' is null then return body ? 'asset'; end if;
    ids:=array[body->>'share'];
  else
    ids:=array(select jsonb_array_elements_text(body->'previous'));
    if cardinality(ids)=0 then return true; end if;
  end if;
  return exists(select from weft.quote_shares s where s.company_id=f.company_id and s.id::text=any(ids)
    and weft.share_open(viewer,s));
end $$;
revoke all on function weft.sheets_open(uuid,uuid,uuid[],uuid[]), weft.share_open(uuid,weft.quote_shares),
  weft.fact_source_open(uuid,weft.audit_facts) from public;

-- The facts of a file now name it, and its link when it is a supplier's.
update weft_meta.actions set keep_days=365
  where action_id in ('core.asset.linked','core.asset.downloaded','core.asset.revoked');

do $$
declare c record; body text;
begin
  for c in select * from (values
    ('weft.asset_visible(uuid)',
      'if weft.original_waits(p_asset)',
      'if exists(select from weft.quote_shares s where s.company_id=weft.require_company() and s.asset_id=p_asset
    and weft.share_open(viewer,s) is not true) then return false; end if;
 if weft.original_waits(p_asset)'),
    ('weft.asset_trace(uuid,text)',
      '''contact'',subject,null)',
      '''contact'',subject,jsonb_build_object(''asset'',item,''share'',
        (select s.id from weft.quote_shares s where s.company_id=weft.require_company() and s.asset_id=item and s.line_id is not null)))'),
    ('weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)',
      'return weft.history_visible_before_access($1,$2,$3,$4,$5,$6);',
      'return weft.history_visible_before_access($1,$2,$3,$4,$5,$6) and weft.fact_source_open(p_person,f);'),
    -- The list of documents, and the ordinary link next to it.
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      '''bound'',weft.document_bound(q.id)',
      '''bound'',exists(select from weft.plugin_sheets f where f.company_id=tenant
        and f.target->>''slot''=''sales.quote.line'' and f.target->>''quote''=q.id::text
        and weft.sheets_open(viewer,q.contact_id,f.purchase_people||f.subject_id,array[f.id]))'),
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      'and f.generation::text=config->>''generation'')',
      'and f.generation::text=config->>''generation''
          and weft.sheets_open(viewer,q.contact_id,f.purchase_people||f.subject_id,array[f.id]))'),
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      'and weft.quote_share_live(s))',
      'and weft.quote_share_live(s) and weft.share_open(viewer,s))'),
    ('weft.quote_share_for(uuid)',
      'and revoked_at is null',
      'and revoked_at is null and line_id is null'),
    -- An open page asks again whether its document may still be read.
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      'if p_mode=''original'' then',
      'if p_mode in (''original'',''check'') then'),
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      'and id=(p_options->>''id'')::uuid and issued_at is not null;',
      'and id=(p_options->>''id'')::uuid and (issued_at is not null or (p_mode=''check'' and actor=viewer));'),
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      'return jsonb_build_object(''pdf''',
      'if p_mode=''check'' then return ''{}''; end if;
    return jsonb_build_object(''pdf'''),
    -- A flow reads the sheet of an owner flow only when it is one itself.
    ('weft.flow_source_before_purpose(uuid,weft.plugins,uuid,jsonb,uuid)',
      'or weft.record_web_owner(viewer))',
      'or (block->>''access''=''owner'' and weft.record_web_owner(viewer)))'),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'weft.flow_source(viewer,card,owner,b,(v->>''id'')::uuid)',
      'weft.flow_source(viewer,card,owner,b||jsonb_build_object(''access'',spec->''access''),(v->>''id'')::uuid)'),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'weft.flow_source(viewer,card,owner,b,s.id)',
      'weft.flow_source(viewer,card,owner,b||jsonb_build_object(''access'',spec->''access''),s.id)'),
    -- The check of an open page says that a picked record is gone, not only that
    -- something changed: the page then removes what it read from it.
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'if v is null then return conflict; end if;',
      'if v is null then return case when target_key->>''phase''=''check'' then ''{"status":"source_unavailable"}'' else conflict end; end if;'),
    -- The id of a hidden sheet answers as an unknown one. Ids stay unique, so this person''s
    -- sheet takes one derived from it, and a lost answer is found again.
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      's.request_id=request_key;',
      's.request_id=request_key;
      if found and prior.actor<>viewer
        and weft.sheets_open(viewer,prior.subject_id,array[prior.subject_id],array[prior.id]) is not true then
        request_key:=md5(request_key::text||viewer::text)::uuid;
        select * into prior from weft.plugin_sheets s where s.company_id=tenant and s.plugin=card.id and s.request_id=request_key;
      end if;'),
    -- Team first, as every other operation that ends in the same rows.
    ('weft.accept_weaker_erasure(text)',
      'if not weft.require_erasure_owner() then return false; end if;',
      'if not weft.require_erasure_owner() then return false; end if;
  perform weft.lock_team(weft.require_company());
  if not weft.require_erasure_owner() then return false; end if;')
  ) x(fn,was,now) loop
    body:=pg_get_functiondef(c.fn::regprocedure);
    if (length(body)-length(replace(body,c.was,'')))<>length(c.was) then
      raise exception 'unexpected definition of %',c.fn;
    end if;
    execute replace(body,c.was,c.now);
  end loop;
end $$;
