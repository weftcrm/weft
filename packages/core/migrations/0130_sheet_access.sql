-- SPDX-License-Identifier: AGPL-3.0-only
-- What was made from a confirmed sheet asks for the access of that sheet: the supplier
-- PDF among a contact's files, the facts of its history, the documents of a quote.
-- The access of one sheet, its people apart: an owner-only flow is the owner's, and the
-- sheet of a quote needs the title and the lines of that quote. The archive uses it too.
create function weft.sheet_row_open(viewer uuid, h weft.plugin_sheets) returns boolean
language sql stable set search_path='' as $$
  select (h.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))
    and (h.target->>'slot'='contact.detail.tab' or exists(
      select from weft.quotes q join weft.contacts c on c.company_id=q.company_id and c.id=q.contact_id
      where q.company_id=h.company_id and q.id=(h.target->>'quote')::uuid and q.contact_id=h.subject_id
        and q.revision=(h.target->>'revision')::int
        and weft.grant_covers(viewer,'quote','read','{title}',q.id,array[c.site_id],c.assignee)
        and weft.grant_covers(viewer,'quote','read','{lines}',q.id,array[c.site_id],c.assignee)))
$$;

-- Some sheets with all their people. Without a sheet that says otherwise, only the owner passes.
create function weft.sheets_open(viewer uuid, anchor uuid, people uuid[], sheets uuid[]) returns boolean
language sql stable set search_path='' as $$
  select not exists(select from unnest(people) x where weft.flow_person_ok(viewer,anchor,x) is not true
      or exists(select from unnest(weft.document_contact_family(x)) t where weft.rights_pending(t)))
    and (cardinality(sheets)>0 or weft.record_web_owner(viewer))
    and not exists(select from weft.plugin_sheets h where h.company_id=weft.require_company()
      and h.id=any(sheets) and weft.sheet_row_open(viewer,h) is not true)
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

-- A sheet with all its people, not only the first one. The list, the history and the repeated
-- id all ask here. The links of the sheet name its people; an older row has no other list.
create function weft.sheet_open(viewer uuid, h weft.plugin_sheets) returns boolean
language sql stable set search_path='' as $$
  select weft.sheets_open(viewer,h.subject_id,h.subject_id||array(select r.subject_id from weft.record_subjects r
    where r.company_id=h.company_id and r.kind='plugin' and r.record_id=h.id),array[h.id])
$$;

-- The history of a sheet and of its PDF: everybody, the owner too, passes the check of the
-- source. A fact whose source is unknown, because it is older or its details expired, is
-- the owner's only.
create function weft.fact_source_open(viewer uuid, f weft.audit_facts) returns boolean
language plpgsql stable set search_path='' as $$
declare body jsonb; h weft.plugin_sheets; ids text[]; readable boolean;
begin
  if f.action_id not in ('core.plugin.record.created','core.plugin.number.assigned','core.asset.linked',
      'core.asset.downloaded','core.asset.revoked','core.quote.share_issued','core.quote.share_revoked')
    then return true; end if;
  select a.body into body from weft.audit_content a where a.company_id=f.company_id and a.fact_id=f.id;
  if body is null then return weft.record_web_owner(viewer); end if;
  if f.action_id like 'core.plugin.%' then
    select * into h from weft.plugin_sheets where company_id=f.company_id and id=(body->>'record_id')::uuid;
    if found then return weft.sheet_open(viewer,h) is true; end if;
    -- An ordinary record of the plugin has its own rules.
    return not body ? 'record_id'
      or exists(select from weft.plugin_data where company_id=f.company_id and id=(body->>'record_id')::uuid)
      or exists(select from weft.plugin_company_records where company_id=f.company_id and id=(body->>'record_id')::uuid)
      or weft.record_web_owner(viewer);
  end if;
  if f.action_id like 'core.asset.%' then
    if body->>'share' is null then return body ? 'asset' or weft.record_web_owner(viewer); end if;
    ids:=array[body->>'share'];
  else
    ids:=array(select jsonb_array_elements_text(body->'previous'));
    if cardinality(ids)=0 then return true; end if;
  end if;
  select bool_or(weft.share_open(viewer,s) is true) into readable from weft.quote_shares s
    where s.company_id=f.company_id and s.id::text=any(ids);
  return coalesce(readable,weft.record_web_owner(viewer));
end $$;
revoke all on function weft.sheet_row_open(uuid,weft.plugin_sheets), weft.sheets_open(uuid,uuid,uuid[],uuid[]), weft.share_open(uuid,weft.quote_shares),
  weft.sheet_open(uuid,weft.plugin_sheets), weft.fact_source_open(uuid,weft.audit_facts) from public;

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
    -- Old facts without a source can be many. The role is read once, and for anybody but the
    -- owner they are left out before the checks of each fact.
    ('weft.record_history_for_s20(text,uuid,uuid)',
      'actions text[];',
      'actions text[];
    reader_owner boolean := weft.record_web_owner(viewer);'),
    ('weft.record_history_for_s20(text,uuid,uuid)',
      'and case when (f.action_id || ''@'' || f.action_version) = any (actions)',
      'and case when (f.action_id || ''@'' || f.action_version) = any (actions)
                  and (reader_owner or f.action_id not in (''core.plugin.record.created'',''core.plugin.number.assigned'',
                      ''core.asset.linked'',''core.asset.downloaded'',''core.asset.revoked'',
                      ''core.quote.share_issued'',''core.quote.share_revoked'')
                    or exists (select from weft.audit_content a where a.company_id = f.company_id and a.fact_id = f.id
                      and (f.action_id not like ''core.asset.%'' or a.body ? ''asset'')))'),
    -- The export of a person has the links of the documents that the reader may open, and
    -- says whether it left any out.
    ('weft.person_request(uuid,text)',
      'where s.company_id=tenant and s.participants && visible)',
      'where s.company_id=tenant and s.participants && visible and weft.share_open(viewer,s))'),
    ('weft.person_request(uuid,text)',
      'from weft.quote_shares s where s.quote_id=q.id)',
      'from weft.quote_shares s where s.quote_id=q.id and weft.share_open(viewer,s))'),
    ('weft.person_request(uuid,text)',
      '''contact'',jsonb_build_object(''name'',person.name',
      '''omitted'',exists(select from weft.quote_shares s where s.company_id=tenant
      and (visible && s.participants or s.quote_id=any(quote_ids)) and weft.share_open(viewer,s) is not true),
    ''contact'',jsonb_build_object(''name'',person.name'),
    -- The list of documents, and the ordinary link next to it.
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      '''bound'',weft.document_bound(q.id)',
      '''bound'',exists(select from weft.plugin_sheets f where f.company_id=tenant
        and f.target->>''slot''=''sales.quote.line'' and f.target->>''quote''=q.id::text
        and weft.sheet_open(viewer,f))'),
    ('weft.plugin_document(text,uuid,jsonb,bytea)',
      'and f.generation::text=config->>''generation'')',
      'and f.generation::text=config->>''generation''
          and weft.sheet_open(viewer,f))'),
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
    -- An open flow does not read a record type of the owner, also for the owner: the sheet
    -- that it saves is open.
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'if spec ? ''catalog'' and mode in (''live'',''manual'') then',
      'if spec ? ''catalog'' and mode in (''live'',''manual'') then
    if spec->>''access'' is distinct from ''owner'' and weft.owner_record(card.manifest,spec->>''catalog'')
      then return ''{"status":"source_unavailable"}''; end if;'),
    -- Older rows of a type that was the owner's stay the owner's. One answer serves the
    -- version of the catalogue, the picks, the pages of options and the whole catalogue.
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'field_persons jsonb; chosen jsonb:=''{}'';',
      'field_persons jsonb; chosen jsonb:=''{}''; owner_rows boolean:=false;'),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'if weft.company_access(viewer,p_plugin,spec->>''catalog'') is not true',
      'owner_rows:=spec->>''access'' is not distinct from ''owner'' and weft.record_web_owner(viewer);
    if weft.company_access(viewer,p_plugin,spec->>''catalog'') is not true'),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'and (not d.owner_only or weft.record_web_owner(viewer));',
      'and (not d.owner_only or owner_rows);'),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'and (not d.owner_only or weft.record_web_owner(viewer)) and d.record_key=(v',
      'and (not d.owner_only or owner_rows) and d.record_key=(v'),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'and (not d.owner_only or weft.record_web_owner(viewer)) order by d.id limit 501) x;',
      'and (not d.owner_only or owner_rows) order by d.id limit 501) x;'),
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      'and (not d.owner_only or weft.record_web_owner(viewer))
            and (needle',
      'and (not d.owner_only or owner_rows)
            and (needle'),
    -- The id of a sheet that this person cannot open, also one of their own, answers as an
    -- unknown one. Ids stay unique, so the new sheet takes one derived from it, and a lost
    -- answer is found again.
    ('weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',
      's.request_id=request_key;',
      's.request_id=request_key;
      while prior.id is not null and weft.sheet_open(viewer,prior) is not true loop
        request_key:=md5(request_key::text||viewer::text)::uuid;
        select * into prior from weft.plugin_sheets s where s.company_id=tenant and s.plugin=card.id and s.request_id=request_key;
      end loop;'),
    -- The archive asks the same function, so that no copy can differ from it.
    ('weft.sheet_archive(uuid,uuid)',
      'and (s.target->>''access'' is distinct from ''owner'' or weft.record_web_owner(viewer))
      and (s.target->>''slot''=''contact.detail.tab'' or exists (
        -- Match quotes_for and quote_lines_for on this exact document, even if a draft line was removed.
        select from weft.quotes q where q.company_id=tenant and q.id=(s.target->>''quote'')::uuid
          and q.contact_id=p_contact and q.revision=(s.target->>''revision'')::int
          and weft.grant_covers(viewer,''quote'',''read'',''{title}'',q.id,array[c.site_id],c.assignee)
          and weft.grant_covers(viewer,''quote'',''read'',''{lines}'',q.id,array[c.site_id],c.assignee)))',
      'and weft.sheet_row_open(viewer,s)'),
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
