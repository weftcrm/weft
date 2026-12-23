-- SPDX-License-Identifier: AGPL-3.0-only
-- Each confirmation is a new immutable plugin record. Links use the same
-- restricted subjects and rights review. Installation purge cannot erase a signature.
create table weft.plugin_sheets (
  company_id uuid not null,
  plugin uuid not null,
  plugin_name text not null,
  generation uuid not null,
  evidence_id uuid,
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null,
  resource text not null,
  target jsonb not null,
  version integer not null check(version>0),
  request_id uuid not null,
  fingerprint text not null,
  actor uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  serial bigint not null,
  payload jsonb not null check(octet_length(payload::text)<=65536),
  unique(company_id,id),
  unique(company_id,plugin,request_id),
  unique(company_id,plugin,resource,subject_id,target,version)
);
alter table weft.plugin_sheets enable row level security;
alter table weft.plugin_sheets force row level security;
create policy sheets_tenant on weft.plugin_sheets using(company_id=weft.current_company_id());
create trigger sheet_links after delete on weft.plugin_sheets
  for each row execute function weft.cleanup_company_links();
create trigger rights_lock before insert or update or delete on weft.plugin_sheets
  for each statement execute function weft.rights_write_lock();

-- S69a calls this both on withdrawal and on replay after a restore.
-- Discard opaque computed output too: it may repeat a protected input.
alter function weft.withdraw_evidence(uuid,boolean) rename to withdraw_evidence_before_sheets;
create function weft.withdraw_evidence(item uuid,health boolean) returns void
language plpgsql set search_path='' as $$
declare sheet record; fields text[];
begin
  perform weft.lock_team(weft.require_company());
  perform weft.withdraw_evidence_before_sheets(item,health);
  if not health then return; end if;
  for sheet in select id,payload from weft.plugin_sheets
    where company_id=weft.require_company() and evidence_id=item for update loop
    fields:=array(select b->>'name' from jsonb_array_elements(sheet.payload#>'{template,blocks}') b
      where b->'protected'='true' and b ? 'name' and (sheet.payload->'values') ? (b->>'name'));
    update weft.plugin_sheets set fingerprint='', evidence_id=null,
      payload=payload||jsonb_build_object('removed',fields,'values',(payload->'values')-fields,
        'decisions',(payload->'decisions')-fields,'output','{"summary":[],"rows":[]}'::jsonb)
      where id=sheet.id;
  end loop;
end $$;
revoke all on function weft.withdraw_evidence(uuid,boolean) from public;

-- Internal archive. Only frozen data, never a runner, even after uninstall or purge.
create function weft.sheet_archive(p_contact uuid,p_sheet uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  c weft.contacts%rowtype; entry weft.plugin_sheets%rowtype; items jsonb:='[]';
begin
  select * into c from weft.contacts where company_id=tenant and id=p_contact and assignee=viewer
    and site_id=any(weft.person_sites(viewer)) and merged_into is null and erased_at is null;
  if not found or weft.company_contact_allowed(viewer,c,true,false) is not true
    or weft.consent_pending(p_contact) then return items; end if;
  for entry in select * from weft.plugin_sheets s
    where s.company_id=tenant and s.subject_id=p_contact and (p_sheet is null or s.id=p_sheet)
      and (s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))
      and (s.target->>'slot'='contact.detail.tab' or exists (
        -- Match quotes_for and quote_lines_for on this exact document, even if a draft line was removed.
        select from weft.quotes q where q.company_id=tenant and q.id=(s.target->>'quote')::uuid
          and q.contact_id=p_contact and q.revision=(s.target->>'revision')::int
          and weft.grant_covers(viewer,'quote','read','{title}',q.id,array[c.site_id],c.assignee)
          and weft.grant_covers(viewer,'quote','read','{lines}',q.id,array[c.site_id],c.assignee)))
    order by s.created_at desc loop
    if p_sheet is null then
      items:=items||jsonb_build_object('id',entry.id,'number',entry.serial,'title',entry.payload#>'{template,title}',
        'pluginId',entry.plugin_name,'generation',entry.generation);
    else
      return jsonb_build_object('status','ok','mode','archive','editable',false,'generation',entry.generation,
        'pluginId',entry.plugin_name,'stamp',encode(sha256(convert_to(entry::text,'UTF8')),'hex'),
        'lineRemoved',entry.target->>'slot'='sales.quote.line' and not exists(
          select from weft.quote_lines l where l.quote_id=(entry.target->>'quote')::uuid
            and l.id=(entry.target->>'line')::uuid),
        'saved',entry.payload||jsonb_build_object('version',entry.version,'id',entry.id,
          'number',entry.serial,'actor',entry.actor,'at',entry.created_at));
    end if;
  end loop;
  return items;
end $$;
revoke all on function weft.sheet_archive(uuid,uuid) from public;
grant execute on function weft.sheet_archive(uuid,uuid) to weft_business;

-- Lock the exact evidence pair for a sheet only after the host has granted consent.
create function weft.sheet_evidence(who uuid,card weft.plugins,purpose text)
returns jsonb language sql volatile set search_path='' as $$
  select b from weft.plugin_company_records s join weft.plugin_company_records d
    on d.plugin=s.plugin and d.company_id=s.company_id
      and d.record_key=s.value->>(card.manifest#>>'{data,consentEvidence,fields,proofRef}')
    cross join lateral (select jsonb_build_object('state',s.id,'version',s.version,
      'proof',d.id,'proofVersion',d.version) b) link
    where s.company_id=card.company_id and s.plugin=card.id
      and s.resource=card.manifest#>>'{data,consentEvidence,state}'
      and d.resource=card.manifest#>>'{data,consentEvidence,proof}'
      and weft.valid_evidence(who,purpose,b) order by s.id limit 1 for share of s,d
$$;
revoke all on function weft.sheet_evidence(uuid,weft.plugins,text) from public;

-- Each phase takes short locks. No transaction spans a plugin process.
-- The second phase re-derives and compares the entire authorization snapshot.
create function weft.plugin_flow(p_plugin text, generation uuid, digest text, target_key jsonb,
  expected text, request_key uuid, fingerprint_key text, submission jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  denied constant jsonb:='{"status":"permission_lost"}';
  conflict constant jsonb:='{"status":"version_changed"}';
  card weft.plugins%rowtype;
  slot_name text:=target_key->>'slot';
  spec jsonb; evidence jsonb; state_name text;
  pending jsonb:='[]'; refused jsonb:='[]'; declarations jsonb:='[]'; recipient jsonb;
  subject uuid; subjects uuid[]; who uuid; c weft.contacts%rowtype;
  q record; historical jsonb; document jsonb; line jsonb; source_data jsonb; catalog_data jsonb;
  editable boolean:=true; mode text:='live'; rights jsonb:='{}';
  scope_key jsonb; resource_name text; stamp text; snapshot jsonb;
  current_sheet weft.plugin_sheets%rowtype; prior weft.plugin_sheets%rowtype;
  item uuid:=gen_random_uuid(); serial_number bigint; next_version integer; fact uuid:=gen_random_uuid();
  history jsonb; result jsonb;
begin
  if submission is not null then perform weft.lock_team(tenant); end if;
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found then return '{"status":"plugin_disabled"}'; end if;
  if generation is distinct from card.context_revision or not exists(
    select from weft.private_plugin_packages pkg where pkg.company_id=tenant and pkg.plugin=card.id
    and pkg.package_digest=digest and pkg.manifest=card.manifest for share)
    then return '{"status":"plugin_updated"}'; end if;
  select v#>'{content,flow}' into spec from jsonb_array_elements(card.manifest->'ui') v
    where v->>'slot'=slot_name and (v->>'lineKind') is not distinct from (target_key->>'lineKind');
  if spec is null or (spec->>'access'='owner' and not weft.record_web_owner(viewer)) then return denied; end if;
  resource_name:=spec->>'resource';
  if slot_name='sales.quote.line' then
    if target_key->'historical'='true' then
      select h into historical from weft.sales_history((target_key->>'quote')::uuid,null) h;
      if historical is null or historical->>'kind' is distinct from 'quote' then return denied; end if;
      document:=historical->'document';
      if document->>'revision' is distinct from target_key->>'revision' then return conflict; end if;
      select l into line from jsonb_array_elements(document->'lines') l where l->>'id'=target_key->>'line';
      if line is null or not spec ? 'extension' then return denied; end if;
      select jsonb_set(line,'{extensions}',jsonb_agg(x)) into line from jsonb_array_elements(line->'extensions') x
        where x->>'schema'=spec->>'extension';
      if line is null then return denied; end if;
      subjects:=array(select subject_id from weft.record_subjects where company_id=tenant
        and kind='sales_revision' and record_id=(target_key->>'quote')::uuid order by subject_id);
      subject:=subjects[1];
      if subject is null then return denied; end if;
      editable:=false;
    else
    select contact_id into subject from weft.quotes where company_id=tenant and id=(target_key->>'quote')::uuid for share;
    if subject is null then return denied; end if;
    select * into q from weft.quotes_for(subject) where id=(target_key->>'quote')::uuid;
    if not found then return denied; end if;
    if q.revision is distinct from (target_key->>'revision')::int then return conflict; end if;
    subject:=q.contact_id;
    editable:=q.can_edit and q.status='draft' and weft.quote_writes_open();
    document:=weft.quote_document_for(q.id);
    select l into line from jsonb_array_elements(document->'lines') l where l->>'id'=target_key->>'line';
    if line is null or (target_key ? 'lineKind' and line->>'kind' is distinct from target_key->>'lineKind')
      then return conflict; end if;
    end if;
  elsif slot_name='contact.detail.tab' then
    subject:=(target_key->>'contact')::uuid;
    if subject is null then return denied; end if;
  elsif slot_name='app.menu' then
    if submission is not null or spec ? 'resource' then return denied; end if;
    editable:=false;
  else return denied; end if;
  if subject is not null then
    if weft.plugin_record_declared(card.manifest,resource_name,'read',array['value']) is not true then return denied; end if;
    subjects:=coalesce(subjects,array[subject]);
    foreach who in array subjects loop
      select * into c from weft.contacts where company_id=tenant and id=who and assignee=viewer
        and site_id=any(weft.person_sites(viewer)) and merged_into is null and erased_at is null for share;
      if not found or weft.company_contact_allowed(viewer,c,true,false) is not true
        or weft.consent_pending(who) then return denied; end if;
      editable:=editable and weft.company_contact_allowed(viewer,c,true,true);
      if spec ? 'purpose' then
        -- Single integration point for the host's current consent decision.
        state_name:=weft.consent_status(who,card,spec->>'purpose');
        if state_name is null then return denied; end if;
        evidence:=null;
        if state_name='yes' then
          evidence:=weft.sheet_evidence(who,card,spec->>'purpose');
          if evidence is null then return denied; end if;
        else
          if weft.grant_covers(viewer,'contact','read','{name}',who,array[c.site_id],c.assignee) is not true
            then return denied; end if;
          recipient:=jsonb_build_object('id',who,'name',c.name);
          if state_name='declared' then declarations:=declarations||recipient;
          elsif state_name='no' then refused:=refused||recipient;
          else pending:=pending||recipient; end if;
        end if;
        -- A missing proof never hides an existing signed sheet.
        if state_name in ('revoked','renew') or (state_name in ('none','no') and exists(
          select from weft.plugin_sheets s where s.company_id=tenant and s.plugin=card.id and s.subject_id=who
            and s.target->>'purpose'=spec->>'purpose' and s.target->'manual'='false')) then
          mode:='revoked'; editable:=false;
        -- Only consent_status can issue this result, after enforcing internalDeclaration.
        elsif state_name='declared' then
          if mode='live' then mode:='declared'; end if;
          editable:=false;
        elsif state_name is distinct from 'yes' then
          if mode<>'revoked' then mode:='manual'; end if;
        end if;
      end if;
      rights:=rights||jsonb_build_object(who::text,jsonb_build_array(c.site_id,evidence));
    end loop;
    -- Never address a request by the document's primary subject. Finish unanswered
    -- requests before offering a review. A declaration needs no new internal grant.
    pending:=pending||refused||declarations;
    if cardinality(subjects)>1 then state_name:=null; end if;
    if (mode='manual' and (historical is not null or not spec ? 'manual'))
      or (target_key ? 'mode' and target_key->>'mode' is distinct from mode) then
      return jsonb_build_object('status','consent_missing','recipients',pending);
    end if;
    if historical is not null then
      scope_key:=target_key-'mode';
    elsif slot_name='sales.quote.line' then
      -- A snapshot is addressed by revision UUID and line UUID, never position or display number.
      scope_key:=jsonb_build_object('slot',slot_name,'quote',q.id,'revision',q.revision,'line',line->>'id');
    else scope_key:=jsonb_build_object('slot',slot_name); end if;
    scope_key:=scope_key||jsonb_build_object('manual',mode='manual','purpose',spec->>'purpose','access',spec->>'access');
    select * into current_sheet from weft.plugin_sheets s where s.company_id=tenant and s.plugin=card.id
      and s.resource=resource_name and s.subject_id=subject and s.target=scope_key order by s.version desc limit 1;
    if target_key ? 'sheet' then
      select * into current_sheet from weft.plugin_sheets s where s.company_id=tenant and s.plugin=card.id
        and s.resource=resource_name and s.subject_id=subject and s.target=scope_key and s.id=(target_key->>'sheet')::uuid;
      if not found then return denied; end if;
      editable:=false;
    end if;
    if mode in ('revoked','declared') and request_key is not null then
      return jsonb_build_object('status','consent_missing','recipients',pending); end if;
    if request_key is not null then
      select * into prior from weft.plugin_sheets s where s.company_id=tenant and s.plugin=card.id and s.request_id=request_key;
      if found then
        if prior.actor<>viewer or prior.fingerprint is distinct from fingerprint_key or prior.target<>scope_key
          or prior.resource<>resource_name or prior.subject_id<>subject then return conflict; end if;
        current_sheet:=prior;
      end if;
    end if;
    if spec ? 'source' and mode='live' and historical is null then
      if weft.company_declared(card.manifest,spec->>'source','read',array['value']) is not true then return denied; end if;
      select jsonb_agg(x) into source_data from (select d.record_key,d.version,d.value from weft.plugin_company_records d
        where d.company_id=tenant and d.plugin=card.id and d.resource=spec->>'source' and not d.company_scoped
        and weft.company_link(viewer,d.id,false)=subject and not exists(
          select from weft.record_subjects rs where rs.kind='plugin' and rs.record_id=d.id and rs.subject_id<>subject)
        order by d.id limit 501) x;
    end if;
  end if;
  if spec ? 'catalog' and mode in ('live','manual') then
    if weft.company_access(viewer,p_plugin,spec->>'catalog') is not true
      or weft.company_declared(card.manifest,spec->>'catalog','read',array['value']) is not true then return denied; end if;
    select jsonb_agg(x) into catalog_data from (select d.record_key,d.version,d.value from weft.plugin_company_records d
      where d.company_id=tenant and d.plugin=card.id and d.resource=spec->>'catalog' and d.company_scoped
      and (not d.owner_only or weft.record_web_owner(viewer)) order by d.id limit 501) x;
  end if;
  if jsonb_array_length(source_data)>500 or jsonb_array_length(catalog_data)>500
    or octet_length(source_data::text)>2097152 or octet_length(catalog_data::text)>2097152 then
    return '{"status":"too_many_records"}'; end if;
  snapshot:=jsonb_build_array(tenant,viewer,card.id,generation,scope_key,rights,mode,editable,
    current_sheet.id,document,source_data,catalog_data);
  stamp:=encode(sha256(convert_to(snapshot::text,'UTF8')),'hex');
  if expected is not null and expected<>stamp and prior.id is null then return conflict; end if;
  if submission is not null and prior.id is null then
    if historical is not null or editable is not true or request_key is null or expected is null or subject is null or not spec ? 'confirm'
      or weft.plugin_record_declared(card.manifest,resource_name,'create',array['value']) is not true then return denied; end if;
    if fingerprint_key is null or fingerprint_key !~ '^[a-f0-9]{64}$'
      or not (submission ?& array['values','decisions','output','template'])
      or jsonb_typeof(submission->'values')<>'object' or jsonb_typeof(submission->'decisions')<>'object'
      then return denied; end if;
    perform weft.disk_admits('upload');
    next_version:=coalesce(current_sheet.version,0)+1;
    serial_number:=weft.allocate_number(card,spec->>'series',request_key,item,resource_name,item::text,null,null,subject);
    if serial_number is null then raise exception 'request collision'; end if;
    insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,evidence_id,id,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
      values(tenant,card.id,p_plugin,generation,(evidence->>'state')::uuid,item,subject,resource_name,scope_key,next_version,request_key,fingerprint_key,viewer,serial_number,submission||jsonb_build_object('author',(select name from weft_auth.users where id=viewer)))
      returning * into current_sheet;
    perform weft.bind_subjects('plugin',item,subject,jsonb_build_object('origin','plugin','label','restricted','subjects',subjects));
    perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.record.created',1,'contact',subject,'plugin_actions',30);
    perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.plugin.record.created',1,'contact',subject,
      jsonb_build_object('installation',card.id,'record_id',item,'version',next_version,'operation','create',
       'reviews',(select jsonb_object_agg(k,v->>'action') from jsonb_each(submission->'decisions') d(k,v))));
    perform weft.close_attempt_row(fact);
    snapshot:=jsonb_set(snapshot,'{8}',to_jsonb(item));
    stamp:=encode(sha256(convert_to(snapshot::text,'UTF8')),'hex');
  end if;
  if subject is not null then
    select jsonb_agg(x) into history from (select s.id,s.serial as number from weft.plugin_sheets s
      where s.company_id=tenant and s.plugin=card.id and s.subject_id=subject and s.resource=resource_name
      and s.target=scope_key order by s.version desc limit 32) x;
  end if;
  result:=jsonb_build_object('status','ok','mode',mode,'consent',state_name,'recipients',pending,'editable',editable,'stamp',stamp,'generation',generation,
    'context',jsonb_build_object('subjects',subjects,'subject',subject,'actor',viewer,'catalog',catalog_data,'source',source_data,
      'line',line,'document',document,'scope',scope_key,'owner',weft.record_web_owner(viewer)),
    'replayed',prior.id is not null,'history',coalesce(history,'[]'));
  if current_sheet.id is not null then
    if mode='revoked' and target_key->>'phase'='print' then
      select current_sheet.payload||jsonb_build_object('values',(current_sheet.payload->'values')-names,
        'decisions',(current_sheet.payload->'decisions')-names,'output','{"summary":[],"rows":[]}'::jsonb)
        into current_sheet.payload from (select array(select b->>'name' from
          jsonb_array_elements(current_sheet.payload#>'{template,blocks}') b
          where b->'protected'='true' and b ? 'name') names) x;
    end if;
    result:=result||jsonb_build_object('saved',current_sheet.payload||jsonb_build_object('version',current_sheet.version,
      'id',current_sheet.id,'number',current_sheet.serial,'actor',current_sheet.actor,'at',current_sheet.created_at));
  end if;
  return result;
end $$;
revoke all on function weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb) from public;
grant execute on function weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb) to weft_business;
