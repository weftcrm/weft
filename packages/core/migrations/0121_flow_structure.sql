-- SPDX-License-Identifier: AGPL-3.0-only
-- Plugin flows that hold a multi-step product line (engine 0.1.1). All additive:
-- a flow without the new parts reads and confirms exactly as 0115 did.
-- * A sheet field reads a confirmed sheet of another flow of the same plugin.
-- * A person field names a contact linked to the document's subject; a side
--   with that person owns its fields, and each protected value needs that
--   person's own consent. One person's No closes only that person's fields.
-- * A pick field chooses one catalogue record by search and pages.
-- The runner evaluates conditions and passes only shown references here. This
-- function re-derives every authority, owner and version from the database.

-- Each protected value names its subject and purpose, so erasure or withdrawal
-- can remove one person's values and keep the rest of the signed sheet.
create table weft.plugin_sheet_owners (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  sheet uuid not null,
  subject_id uuid not null,
  purpose text not null,
  evidence_id uuid,
  fields text[] not null check (cardinality(fields) between 1 and 128),
  removed_at timestamptz,
  unique (company_id, id),
  unique (company_id, sheet, subject_id, purpose),
  foreign key (company_id, sheet) references weft.plugin_sheets (company_id, id) on delete cascade
);
create index plugin_sheet_owners_subject on weft.plugin_sheet_owners (company_id, subject_id);
create index plugin_sheet_owners_evidence on weft.plugin_sheet_owners (company_id, evidence_id)
  where evidence_id is not null;
alter table weft.plugin_sheet_owners enable row level security;
alter table weft.plugin_sheet_owners force row level security;
create policy sheet_owners_tenant on weft.plugin_sheet_owners
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());
create trigger rights_lock before insert or update or delete on weft.plugin_sheet_owners
  for each statement execute function weft.rights_write_lock();

-- Sheets confirmed before this migration: their protected values that are still
-- present belong to the sheet's subject and purpose. Idempotent: a sheet that
-- already has its row, or has no such value, is left alone.
do $$
declare
  found_setting text := current_setting('weft.company_id', true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform set_config('weft.company_id', company::text, true);
    insert into weft.plugin_sheet_owners(company_id,sheet,subject_id,purpose,evidence_id,fields)
      select s.company_id,s.id,s.subject_id,s.target->>'purpose',s.evidence_id,f.names
      from weft.plugin_sheets s
      cross join lateral (select array(select b->>'name' from jsonb_array_elements(s.payload#>'{template,blocks}') b
        where b->'protected'='true' and b ? 'name' and (s.payload->'values') ? (b->>'name')
          and not coalesce(s.payload->'removed','[]') ? (b->>'name')) names) f
      where s.company_id=company and s.target->>'purpose' is not null
        and s.target->'manual' is distinct from 'true' and cardinality(f.names) between 1 and 128
      on conflict (company_id,sheet,subject_id,purpose) do nothing;
  end loop;
  perform set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- A line template with 128 blocks and 256 messages per language is stored in each sheet.
alter table weft.plugin_sheets drop constraint plugin_sheets_payload_check;
alter table weft.plugin_sheets add constraint plugin_sheets_payload_check
  check (octet_length(payload::text) <= 262144);

-- Remove the named values of one sheet, keeping its number, version and signature row.
create function weft.sheet_remove_fields(p_sheet uuid, p_fields text[]) returns void
language sql set search_path='' as $$
  update weft.plugin_sheets set fingerprint='',
    payload=payload||jsonb_build_object(
      'removed',(select coalesce(jsonb_agg(distinct x),'[]') from (
        select jsonb_array_elements_text(coalesce(payload->'removed','[]')) x
        union select unnest(p_fields)) f),
      'values',(payload->'values')-p_fields,
      'decisions',(payload->'decisions')-p_fields,
      'output','{"summary":[],"rows":[]}'::jsonb)
  where company_id=weft.require_company() and id=p_sheet and cardinality(p_fields)>0
$$;
revoke all on function weft.sheet_remove_fields(uuid,text[]) from public;

-- Withdrawal closes the values bound to that evidence only, not those of other people.
alter function weft.withdraw_evidence(uuid,boolean) rename to withdraw_evidence_before_owners;
create function weft.withdraw_evidence(item uuid,health boolean) returns void
language plpgsql set search_path='' as $$
declare owner record;
begin
  perform weft.withdraw_evidence_before_owners(item,health);
  if not health then return; end if;
  perform weft.lock_team(weft.require_company());
  for owner in select o.* from weft.plugin_sheet_owners o
    where o.company_id=weft.require_company() and o.evidence_id=item and o.removed_at is null for update loop
    perform weft.sheet_remove_fields(owner.sheet,owner.fields);
    update weft.plugin_sheet_owners set removed_at=clock_timestamp(), evidence_id=null
      where company_id=owner.company_id and sheet=owner.sheet and subject_id=owner.subject_id and purpose=owner.purpose;
  end loop;
end $$;
revoke all on function weft.withdraw_evidence(uuid,boolean) from public;

-- Purpose erasure for one person: remove only that person's values of that purpose.
create function weft.erase_sheet_values(p_subject uuid,p_plugin uuid,p_purpose text) returns integer
language plpgsql set search_path='' as $$
declare owner record; total integer:=0;
begin
  perform weft.lock_team(weft.require_company());
  for owner in select o.* from weft.plugin_sheet_owners o join weft.plugin_sheets s
      on s.company_id=o.company_id and s.id=o.sheet
    where o.company_id=weft.require_company() and o.subject_id=p_subject and o.purpose=p_purpose
      and s.plugin=p_plugin and o.removed_at is null for update of o loop
    perform weft.sheet_remove_fields(owner.sheet,owner.fields);
    update weft.plugin_sheet_owners set removed_at=clock_timestamp(), evidence_id=null
      where company_id=owner.company_id and sheet=owner.sheet and subject_id=owner.subject_id and purpose=owner.purpose;
    total:=total+1;
  end loop;
  return total;
end $$;
revoke all on function weft.erase_sheet_values(uuid,uuid,text) from public;

-- The person field that owns each input, or null for the document's own subject.
-- A side with a person owns its fields until the next side or the next step. The
-- same derivation as fieldPersons in @weft/plugin-ui, and tested against it.
create function weft.flow_field_persons(spec jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare b jsonb; person jsonb:='null'; result jsonb:='{}';
begin
  for b in select x from jsonb_array_elements(coalesce(spec->'blocks','[]')) with ordinality t(x,i) order by i loop
    if b->>'component'='step' then person:='null';
    elsif b->>'component'='side' then person:=coalesce(b->'person','null');
    elsif b ? 'name' then
      result:=result||jsonb_build_object(b->>'name',case when b->>'component'='person' then 'null'::jsonb else person end);
    end if;
  end loop;
  return result;
end $$;
revoke all on function weft.flow_field_persons(jsonb) from public;

-- The contact that owns a field: the subject, or the chosen person of its side.
-- Null when that person is not chosen: never the subject in that person's place.
create function weft.flow_field_owner(persons jsonb,field text,subject uuid,chosen jsonb) returns uuid
language sql immutable set search_path='' as $$
  select case when not persons ? field then null
    when jsonb_typeof(persons->field)='null' then subject
    when chosen->>(persons->>field) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (chosen->>(persons->>field))::uuid end
$$;
revoke all on function weft.flow_field_owner(jsonb,text,uuid,jsonb) from public;

-- The parts of engine 0.1.1, as usesStructure in @weft/plugin-ui.
create function weft.flow_structured(spec jsonb) returns boolean
language sql immutable set search_path='' as $$
  select spec ? 'propose' or exists(select from jsonb_array_elements(coalesce(spec->'blocks','[]')) x
    where x ? 'when' or x ? 'person' or x ? 'prefill' or x->>'component' in ('sheet','person','pick'))
$$;
revoke all on function weft.flow_structured(jsonb) from public;

-- The document's subject, or a contact linked to it, that this person may work on.
-- company_contact_allowed checks the site, the assignment and the visible notes.
create function weft.flow_person_ok(viewer uuid,anchor uuid,who uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.contacts c where c.company_id=weft.require_company() and c.id=who
    and c.merged_into is null
    and c.erased_at is null and weft.company_contact_allowed(viewer,c,true,false)
    and not weft.consent_pending(who)
    and (who=anchor or exists(select from weft.contact_relations r where r.company_id=c.company_id
      and r.type is not null and r.first_id=least(who,anchor) and r.second_id=greatest(who,anchor))))
$$;
revoke all on function weft.flow_person_ok(uuid,uuid,uuid) from public;

-- One per-person closing for every reader of a sheet: plugin_flow and sheet_archive.
-- Another person's values stay closed while that person is out of reach. A printed
-- copy also leaves out the values of anyone whose consent is not live now, and of
-- values not bound to a proof once the 0119 history rule says no. A closed value
-- takes the computed output with it: the output may repeat it.
create function weft.sheet_open_payload(viewer uuid,anchor uuid,sheet weft.plugin_sheets,card weft.plugins,print boolean)
returns jsonb language plpgsql stable set search_path='' as $$
declare closed text[];
begin
  if not coalesce(sheet.payload ? 'owners',false) then return sheet.payload; end if;
  closed:=array(select n from jsonb_each(sheet.payload->'owners') o(n,ov)
    where ((ov->>'subject')::uuid<>anchor and not weft.flow_person_ok(viewer,anchor,(ov->>'subject')::uuid))
      or (print and (card.id is null
        or weft.consent_status((ov->>'subject')::uuid,card,ov->>'purpose') is distinct from 'yes'
        or (not exists(select from weft.plugin_sheet_owners w where w.company_id=sheet.company_id
              and w.sheet=sheet.id and w.subject_id=(ov->>'subject')::uuid and w.purpose=ov->>'purpose'
              and w.evidence_id is not null and w.removed_at is null)
          and weft.history_status((ov->>'subject')::uuid,card.id,ov->>'purpose') is not distinct from 'no'))));
  if cardinality(closed)=0 then return sheet.payload; end if;
  return sheet.payload||jsonb_build_object('closed',to_jsonb(closed),
    'values',(sheet.payload->'values')-closed,'decisions',(sheet.payload->'decisions')-closed,
    'output','{"summary":[],"rows":[]}'::jsonb);
end $$;
revoke all on function weft.sheet_open_payload(uuid,uuid,weft.plugin_sheets,weft.plugins,boolean) from public;

-- The internal archive applies the same per-person closing as plugin_flow.
create or replace function weft.sheet_archive(p_contact uuid,p_sheet uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  c weft.contacts%rowtype; entry weft.plugin_sheets%rowtype; items jsonb:='[]'; card weft.plugins%rowtype;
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
      select * into card from weft.plugins p where p.company_id=tenant and p.id=entry.plugin;
      return jsonb_build_object('status','ok','mode','archive','editable',false,'generation',entry.generation,
        'pluginId',entry.plugin_name,'stamp',encode(sha256(convert_to(entry::text,'UTF8')),'hex'),
        'lineRemoved',entry.target->>'slot'='sales.quote.line' and not exists(
          select from weft.quote_lines l where l.quote_id=(entry.target->>'quote')::uuid
            and l.id=(entry.target->>'line')::uuid),
        'saved',weft.sheet_open_payload(viewer,p_contact,entry,card,false)||jsonb_build_object('version',entry.version,'id',entry.id,
          'number',entry.serial,'actor',entry.actor,'at',entry.created_at));
    end if;
  end loop;
  return items;
end $$;

-- The confirmed sheet of another flow that this person may read now, or null.
-- Consent, assignment, site, access and redaction are read again on every call.
-- Only the latest version of a sheet is a source, never one with a removed declared
-- field, and only the values of its owner are read: another person's are left out.
-- owners names the person and purpose of each protected value read.
create function weft.flow_source(viewer uuid,card weft.plugins,owner uuid,block jsonb,item uuid)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',s.id,'number',s.serial,'version',s.version,'at',s.created_at,
      'digest',encode(sha256(convert_to(s.payload::text,'UTF8')),'hex'),
      'values',coalesce((select jsonb_object_agg(k,v) from jsonb_each(s.payload->'values') e(k,v)
        where k in (select jsonb_array_elements_text(block->'fields'))
          and coalesce(s.payload#>>array['owners',k,'subject'],owner::text)=owner::text),'{}'),
      'owners',coalesce((select jsonb_object_agg(k,jsonb_build_object('subject',owner,'purpose',s.target->>'purpose'))
        from jsonb_each(s.payload->'values') e(k,v)
        where k in (select jsonb_array_elements_text(block->'fields'))
          and coalesce(s.payload#>>array['owners',k,'subject'],owner::text)=owner::text
          and exists(select from jsonb_array_elements(s.payload#>'{template,blocks}') t
            where t->>'name'=k and t->'protected'='true')),'{}'))
    from weft.plugin_sheets s
    where s.company_id=card.company_id and s.plugin=card.id and s.subject_id=owner
      and (item is null or s.id=item)
      and s.target->>'slot'=block#>>'{from,slot}'
      and s.resource=(select v#>>'{content,flow,resource}' from jsonb_array_elements(card.manifest->'ui') v
        where v->>'slot'=block#>>'{from,slot}' and not v ? 'lineKind')
      and (s.target->>'access' is distinct from 'owner' or weft.record_web_owner(viewer))
      and not exists(select from weft.plugin_sheets n where n.company_id=s.company_id and n.plugin=s.plugin
        and n.resource=s.resource and n.subject_id=s.subject_id and n.target=s.target and n.version>s.version)
      and not coalesce(s.payload->'removed','[]') ?| array(select jsonb_array_elements_text(block->'fields'))
      and (s.target->>'purpose' is null or s.target->'manual'='true'
        or (weft.consent_status(owner,card,s.target->>'purpose')='yes'
          -- Values not bound to a proof are old data: after a No they stay closed under
          -- the 0119 history rule, even after an ordinary yes.
          and (s.evidence_id is not null or exists(select from weft.plugin_sheet_owners w
              where w.company_id=s.company_id and w.sheet=s.id and w.subject_id=owner
                and w.evidence_id is not null and w.removed_at is null)
            or weft.history_status(owner,card.id,s.target->>'purpose') is distinct from 'no')))
    order by s.created_at desc, s.id limit 1
$$;
revoke all on function weft.flow_source(uuid,weft.plugins,uuid,jsonb,uuid) from public;

-- Each phase takes short locks. No transaction spans a plugin process.
-- The second phase re-derives and compares the entire authorization snapshot.
-- answers: {persons:{field:uuid}, sheets:{field:{id,owner}}, picks:{field:key},
--   list:{field,owner?,query,page}, basis?} built by the runner from shown answers only.
create function weft.plugin_flow(p_plugin text, generation uuid, digest text, target_key jsonb,
  expected text, request_key uuid, fingerprint_key text, submission jsonb, answers jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  denied constant jsonb:='{"status":"permission_lost"}';
  conflict constant jsonb:='{"status":"version_changed"}';
  card weft.plugins%rowtype;
  slot_name text:=target_key->>'slot';
  spec jsonb; evidence jsonb; state_name text; primary_state text;
  pending jsonb:='[]'; refused jsonb:='[]'; declarations jsonb:='[]'; recipient jsonb;
  subject uuid; subjects uuid[]; persons uuid[]:='{}'; who uuid; c weft.contacts%rowtype;
  q record; historical jsonb; document jsonb; line jsonb; source_data jsonb; catalog_data jsonb;
  editable boolean:=true; mode text:='live'; rights jsonb:='{}';
  scope_key jsonb; resource_name text; stamp text; snapshot jsonb;
  current_sheet weft.plugin_sheets%rowtype; prior weft.plugin_sheets%rowtype;
  item uuid:=gen_random_uuid(); serial_number bigint; next_version integer; fact uuid:=gen_random_uuid();
  history jsonb; result jsonb;
  people_flow boolean; paged boolean; catalog_digest text;
  states jsonb:='{}'; evidences jsonb:='{}'; person_rights jsonb:='{}';
  sources jsonb:='{}'; picked jsonb:='{}'; options jsonb; basis text;
  b jsonb; k text; v jsonb; owner uuid; owners jsonb:='{}';
  page integer; needle text; listing jsonb; all_subjects uuid[];
  field_persons jsonb; chosen jsonb:='{}';
begin
  if submission is not null then perform weft.lock_team(tenant); end if;
  if answers is not null and (jsonb_typeof(answers)<>'object' or exists(select from jsonb_object_keys(answers) n
    where n not in ('persons','sheets','picks','list','basis'))) then return denied; end if;
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found then return '{"status":"plugin_disabled"}'; end if;
  if generation is distinct from card.context_revision or not exists(
    select from weft.private_plugin_packages pkg where pkg.company_id=tenant and pkg.plugin=card.id
    and pkg.package_digest=digest and pkg.manifest=card.manifest for share)
    then return '{"status":"plugin_updated"}'; end if;
  select v2#>'{content,flow}' into spec from jsonb_array_elements(card.manifest->'ui') v2
    where v2->>'slot'=slot_name and (v2->>'lineKind') is not distinct from (target_key->>'lineKind');
  if spec is null or (spec->>'access'='owner' and not weft.record_web_owner(viewer)) then return denied; end if;
  resource_name:=spec->>'resource';
  field_persons:=weft.flow_field_persons(spec);
  people_flow:=exists(select from jsonb_array_elements(spec->'blocks') x where x->>'component'='person');
  paged:=exists(select from jsonb_array_elements(spec->'blocks') x where x->>'component'='pick');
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
    -- Chosen people: a person field of this flow names the subject or a linked contact.
    if people_flow and historical is null then
      for k,v in select * from jsonb_each(coalesce(answers->'persons','{}')) loop
        if jsonb_typeof(v)<>'string' or not exists(select from jsonb_array_elements(spec->'blocks') x
            where x->>'component'='person' and x->>'name'=k)
          or (v#>>'{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          or not weft.flow_person_ok(viewer,subject,(v#>>'{}')::uuid) then return denied; end if;
        if not ((v#>>'{}')::uuid=any(subjects||persons)) then persons:=persons||(v#>>'{}')::uuid; end if;
        chosen:=chosen||jsonb_build_object(k,v);
      end loop;
    end if;
    foreach who in array subjects||persons loop
      select * into c from weft.contacts where company_id=tenant and id=who and assignee=viewer
        and site_id=any(weft.person_sites(viewer)) and merged_into is null and erased_at is null for share;
      if not found or weft.company_contact_allowed(viewer,c,true,false) is not true
        or weft.consent_pending(who) then return denied; end if;
      editable:=editable and weft.company_contact_allowed(viewer,c,true,true);
      evidence:=null;
      if spec ? 'purpose' then
        -- Single integration point for the host's current consent decision.
        state_name:=weft.consent_status(who,card,spec->>'purpose');
        if state_name is null then return denied; end if;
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
        if people_flow then
          -- Each person's answer closes only that person's fields. The flow stays live.
          states:=states||jsonb_build_object(who::text,jsonb_build_object('consent',state_name,
            'name',case when weft.grant_covers(viewer,'contact','read','{name}',who,array[c.site_id],c.assignee)
              then c.name end));
          if who=subject then primary_state:=state_name; end if;
        -- A missing proof never hides an existing signed sheet.
        elsif state_name in ('revoked','renew') or (state_name in ('none','no') and exists(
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
      elsif people_flow then
        states:=states||jsonb_build_object(who::text,jsonb_build_object('consent',null,
          'name',case when weft.grant_covers(viewer,'contact','read','{name}',who,array[c.site_id],c.assignee)
            then c.name end));
      end if;
      evidences:=evidences||jsonb_build_object(who::text,evidence);
      if who=any(subjects) then
        rights:=rights||jsonb_build_object(who::text,jsonb_build_array(c.site_id,evidence));
      else
        person_rights:=person_rights||jsonb_build_object(who::text,jsonb_build_array(c.site_id,evidence,state_name));
      end if;
    end loop;
    if people_flow then state_name:=null; evidence:=evidences->(subject::text); end if;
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
    -- In a people flow the subject's linked records need the subject's own consent.
    if spec ? 'source' and mode='live' and historical is null
      and (not people_flow or not spec ? 'purpose' or primary_state='yes') then
      if weft.company_declared(card.manifest,spec->>'source','read',array['value']) is not true then return denied; end if;
      select jsonb_agg(x) into source_data from (select d.record_key,d.version,d.value from weft.plugin_company_records d
        where d.company_id=tenant and d.plugin=card.id and d.resource=spec->>'source' and not d.company_scoped
        and weft.company_link(viewer,d.id,false)=subject and not exists(
          select from weft.record_subjects rs where rs.kind='plugin' and rs.record_id=d.id and rs.subject_id<>subject)
        order by d.id limit 501) x;
    end if;
    -- Confirmed sheets of another flow, read again for the shown sheet fields only.
    if historical is null then
      for k,v in select * from jsonb_each(coalesce(answers->'sheets','{}')) loop
        select x into b from jsonb_array_elements(spec->'blocks') x where x->>'component'='sheet' and x->>'name'=k;
        if b is null or jsonb_typeof(v)<>'object'
          or exists(select from jsonb_object_keys(v) n where n not in ('id','owner'))
          or coalesce(v->>'id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          then return denied; end if;
        -- The owner comes from the manifest and the chosen people, never from the caller.
        owner:=weft.flow_field_owner(field_persons,k,subject,chosen);
        if owner is null or (v ? 'owner' and v->>'owner' is distinct from owner::text)
          or not owner=any(subjects||persons) then return denied; end if;
        v:=weft.flow_source(viewer,card,owner,b,(v->>'id')::uuid);
        if v is null then return '{"status":"source_unavailable"}'; end if;
        sources:=sources||jsonb_build_object(k,v);
      end loop;
    end if;
  end if;
  if spec ? 'catalog' and mode in ('live','manual') then
    if weft.company_access(viewer,p_plugin,spec->>'catalog') is not true
      or weft.company_declared(card.manifest,spec->>'catalog','read',array['value']) is not true then return denied; end if;
    if paged then
      -- A searched catalogue is never loaded whole. Its digest still versions every page.
      select encode(sha256(convert_to(coalesce(string_agg(d.record_key||':'||d.version,',' order by d.record_key),''),'UTF8')),'hex')
        into catalog_digest from weft.plugin_company_records d
        where d.company_id=tenant and d.plugin=card.id and d.resource=spec->>'catalog' and d.company_scoped
          and (not d.owner_only or weft.record_web_owner(viewer));
      for k,v in select * from jsonb_each(coalesce(answers->'picks','{}')) loop
        select x into b from jsonb_array_elements(spec->'blocks') x where x->>'component'='pick' and x->>'name'=k;
        if b is null or jsonb_typeof(v)<>'string' then return denied; end if;
        select jsonb_build_object('key',d.record_key,'version',d.version,'label',coalesce(d.value->>(b->>'show'),d.record_key),'value',d.value)
          into v from weft.plugin_company_records d
          where d.company_id=tenant and d.plugin=card.id and d.resource=spec->>'catalog' and d.company_scoped
            and (not d.owner_only or weft.record_web_owner(viewer)) and d.record_key=(v#>>'{}');
        if v is null then return conflict; end if;
        picked:=picked||jsonb_build_object(k,v);
      end loop;
    else
    select jsonb_agg(x) into catalog_data from (select d.record_key,d.version,d.value from weft.plugin_company_records d
      where d.company_id=tenant and d.plugin=card.id and d.resource=spec->>'catalog' and d.company_scoped
      and (not d.owner_only or weft.record_web_owner(viewer)) order by d.id limit 501) x;
    end if;
  end if;
  if jsonb_array_length(source_data)>500 or jsonb_array_length(catalog_data)>500
    or octet_length(source_data::text)>2097152 or octet_length(catalog_data::text)>2097152 then
    return '{"status":"too_many_records"}'; end if;
  -- One page of options for a person, sheet or pick field: search, declared order, never a silent cut.
  if answers ? 'list' then
    select x into b from jsonb_array_elements(spec->'blocks') x
      where x->>'name'=answers#>>'{list,field}' and x->>'component' in ('person','sheet','pick');
    if jsonb_typeof(answers->'list')<>'object'
      or (answers->'list' ? 'page' and (jsonb_typeof(answers#>'{list,page}')<>'number'
        or answers#>>'{list,page}' !~ '^[0-9]{1,4}$'))
      or (answers->'list' ? 'query' and jsonb_typeof(answers#>'{list,query}')<>'string') then return denied; end if;
    page:=coalesce((answers#>>'{list,page}')::integer,0);
    needle:=lower(coalesce(answers#>>'{list,query}',''));
    if b is null or page not between 0 and 1000 or length(needle)>64
      or (subject is null and b->>'component'<>'pick') then return denied; end if;
    if b->>'component'='person' then
      select jsonb_agg(jsonb_build_object('id',x.id,'label',x.name) order by x.name,x.id) into listing from (
        select ct.id,ct.name from weft.contacts ct where ct.company_id=tenant and weft.flow_person_ok(viewer,subject,ct.id)
          and weft.grant_covers(viewer,'contact','read','{name}',ct.id,array[ct.site_id],ct.assignee)
          and (needle='' or strpos(lower(ct.name),needle)>0)
        order by ct.name,ct.id offset page*20 limit 21) x;
    elsif b->>'component'='sheet' then
      owner:=weft.flow_field_owner(field_persons,b->>'name',subject,chosen);
      if owner is null or (answers->'list' ? 'owner' and answers#>>'{list,owner}' is distinct from owner::text)
        or not owner=any(subjects||persons) then return denied; end if;
      select jsonb_agg(jsonb_build_object('id',x.id,'label',x.serial::text,'number',x.serial,'version',x.version,'at',x.created_at)
        order by x.created_at desc,x.id) into listing from (
        select s.id,s.serial,s.version,s.created_at from weft.plugin_sheets s
          where s.company_id=tenant and s.plugin=card.id and s.subject_id=owner
            and weft.flow_source(viewer,card,owner,b,s.id) is not null
            and (needle='' or strpos(s.serial::text,needle)=1)
          order by s.created_at desc,s.id offset page*20 limit 21) x;
    else
      if not paged or not (spec ? 'catalog') or mode not in ('live','manual') then return denied; end if;
      select jsonb_agg(jsonb_build_object('id',x.record_key,'label',x.label,'version',x.version)
        order by x.n) into listing from (
        select d.record_key,d.version,coalesce(d.value->>(b->>'show'),d.record_key) label,
          row_number() over (order by case when b->>'order'='desc' then null else d.value->>(b->>'show') end asc,
            case when b->>'order'='desc' then d.value->>(b->>'show') end desc, d.record_key) n
          from weft.plugin_company_records d
          where d.company_id=tenant and d.plugin=card.id and d.resource=spec->>'catalog' and d.company_scoped
            and (not d.owner_only or weft.record_web_owner(viewer))
            and (needle='' or strpos(lower(coalesce(d.value->>(b->>'show'),'')),needle)>0
              or strpos(lower(d.record_key),needle)=1)
          order by n offset page*20 limit 21) x;
    end if;
    listing:=coalesce(listing,'[]');
    options:=jsonb_build_object('page',page,'more',jsonb_array_length(listing)>20,
      'items',coalesce((select jsonb_agg(e order by i) from jsonb_array_elements(listing) with ordinality t(e,i) where i<=20),'[]'));
  end if;
  snapshot:=jsonb_build_array(tenant,viewer,card.id,generation,scope_key,rights,mode,editable,
    current_sheet.id,document,source_data,catalog_data);
  if catalog_digest is not null then snapshot:=snapshot||to_jsonb(catalog_digest); end if;
  stamp:=encode(sha256(convert_to(snapshot::text,'UTF8')),'hex');
  -- The value-dependent authority: chosen people, sheets read and records picked.
  basis:=encode(sha256(convert_to(jsonb_build_array(person_rights,states,
    (select coalesce(jsonb_object_agg(k2,jsonb_build_array(e->'id',e->'version',e->'digest')),'{}') from jsonb_each(sources) s2(k2,e)),
    (select coalesce(jsonb_object_agg(k2,jsonb_build_array(e->'key',e->'version')),'{}') from jsonb_each(picked) p2(k2,e)))::text,'UTF8')),'hex');
  if expected is not null and expected<>stamp and prior.id is null then return conflict; end if;
  if answers ? 'basis' and answers->>'basis' is distinct from basis and prior.id is null then return conflict; end if;
  -- A flow with engine 0.1.1 parts confirms only against the basis its page read.
  if submission is not null and prior.id is null and weft.flow_structured(spec)
    and not coalesce(answers ? 'basis',false) then return conflict; end if;
  if submission is not null and prior.id is null then
    if historical is not null or editable is not true or request_key is null or expected is null or subject is null or not spec ? 'confirm'
      or weft.plugin_record_declared(card.manifest,resource_name,'create',array['value']) is not true then return denied; end if;
    if fingerprint_key is null or fingerprint_key !~ '^[a-f0-9]{64}$'
      or not (submission ?& array['values','decisions','output','template'])
      or jsonb_typeof(submission->'values')<>'object' or jsonb_typeof(submission->'decisions')<>'object'
      then return denied; end if;
    -- The people of the submission are exactly the people chosen and checked above.
    if exists(select from jsonb_array_elements(spec->'blocks') x where x->>'component'='person'
        and submission#>'{values}'->(x->>'name') is distinct from chosen->(x->>'name')) then return denied; end if;
    -- Every protected value belongs to the person of its side, or to the subject, and
    -- needs that person's own consent now. Derived here from the manifest and people.
    if spec ? 'purpose' then
      for b in select x from jsonb_array_elements(spec->'blocks') x loop
        if b->'protected'='true' and b ? 'name' and submission->'values' ? (b->>'name') then
          owner:=weft.flow_field_owner(field_persons,b->>'name',subject,chosen);
          if owner is null or not owner=any(subjects||persons)
            or (people_flow and states#>>array[owner::text,'consent'] is distinct from 'yes')
            or (not people_flow and (mode<>'live' or evidence is null))
            or submission#>>array['owners',b->>'name','subject'] is distinct from owner::text
            or submission#>>array['owners',b->>'name','purpose'] is distinct from spec->>'purpose'
            then return denied; end if;
          owners:=jsonb_set(owners,array[owner::text],coalesce(owners->(owner::text),'[]')||to_jsonb(b->>'name'));
        end if;
      end loop;
      if exists(select from jsonb_object_keys(coalesce(submission->'owners','{}')) n
        where not exists(select from jsonb_each(owners) o(s,f) where f ? n)) then return denied; end if;
    elsif coalesce(submission->'owners','{}')<>'{}' then return denied;
    end if;
    perform weft.disk_admits('upload');
    next_version:=coalesce(current_sheet.version,0)+1;
    serial_number:=weft.allocate_number(card,spec->>'series',request_key,item,resource_name,item::text,null,null,subject);
    if serial_number is null then raise exception 'request collision'; end if;
    insert into weft.plugin_sheets(company_id,plugin,plugin_name,generation,evidence_id,id,subject_id,resource,target,version,request_id,fingerprint,actor,serial,payload)
      values(tenant,card.id,p_plugin,generation,case when people_flow then null else (evidence->>'state')::uuid end,
        item,subject,resource_name,scope_key,next_version,request_key,fingerprint_key,viewer,serial_number,
        submission||jsonb_build_object('author',(select name from weft_auth.users where id=viewer)))
      returning * into current_sheet;
    for k,v in select * from jsonb_each(owners) loop
      insert into weft.plugin_sheet_owners(company_id,sheet,subject_id,purpose,evidence_id,fields)
        values(tenant,item,k::uuid,spec->>'purpose',(evidences#>>array[k,'state'])::uuid,
          array(select jsonb_array_elements_text(v)));
    end loop;
    all_subjects:=array(select distinct x from unnest(subjects||persons) x where x=subject
      or exists(select from jsonb_each_text(submission->'values') e(n,val) where val=x::text));
    perform weft.bind_subjects('plugin',item,subject,jsonb_build_object('origin','plugin','label','restricted',
      'subjects',to_jsonb(case when people_flow then all_subjects else subjects end)));
    perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.record.created',1,'contact',subject,'plugin_actions',30);
    perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.plugin.record.created',1,'contact',subject,
      jsonb_build_object('installation',card.id,'record_id',item,'version',next_version,'operation','create',
       'reviews',(select jsonb_object_agg(k2,v2->>'action') from jsonb_each(submission->'decisions') d(k2,v2))));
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
      'line',line,'document',document,'scope',scope_key,'owner',weft.record_web_owner(viewer),
      'people',to_jsonb(persons),'sheets',sources,'picks',picked),
    'replayed',prior.id is not null,'history',coalesce(history,'[]'),'basis',basis);
  if people_flow then
    result:=result||jsonb_build_object('people',states,'consent',primary_state);
  end if;
  if sources<>'{}' then
    result:=result||jsonb_build_object('sources',(select jsonb_object_agg(k2,e-'digest') from jsonb_each(sources) s2(k2,e)));
  end if;
  if picked<>'{}' then
    result:=result||jsonb_build_object('picked',(select jsonb_object_agg(k2,e-'value') from jsonb_each(picked) p2(k2,e)));
  end if;
  if options is not null then result:=result||jsonb_build_object('options',options); end if;
  if current_sheet.id is not null then
    if mode='revoked' and target_key->>'phase'='print' then
      select current_sheet.payload||jsonb_build_object('values',(current_sheet.payload->'values')-names,
        'decisions',(current_sheet.payload->'decisions')-names,'output','{"summary":[],"rows":[]}'::jsonb)
        into current_sheet.payload from (select array(select b2->>'name' from
          jsonb_array_elements(current_sheet.payload#>'{template,blocks}') b2
          where b2->'protected'='true' and b2 ? 'name') names) x;
    end if;
    current_sheet.payload:=weft.sheet_open_payload(viewer,subject,current_sheet,card,target_key->>'phase'='print');
    result:=result||jsonb_build_object('saved',current_sheet.payload||jsonb_build_object('version',current_sheet.version,
      'id',current_sheet.id,'number',current_sheet.serial,'actor',current_sheet.actor,'at',current_sheet.created_at));
  end if;
  return result;
end $$;
revoke all on function weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb) from public;
grant execute on function weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb) to weft_business;

-- The 0115 entry point keeps its contract: no answers, no new parts.
create or replace function weft.plugin_flow(p_plugin text, generation uuid, digest text, target_key jsonb,
  expected text, request_key uuid, fingerprint_key text, submission jsonb)
returns jsonb language sql volatile security definer set search_path='' as $$
  select weft.plugin_flow(p_plugin,generation,digest,target_key,expected,request_key,fingerprint_key,submission,null)
$$;
