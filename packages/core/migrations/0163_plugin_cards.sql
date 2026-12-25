-- SPDX-License-Identifier: AGPL-3.0-only
-- The description of the export of a person can be a signed file of the package in place of a part
-- of the card. The text is kept beside the package, so the export works with the plugin off or
-- removed, and it goes with the plugin and its records.

-- Whether the kept text is the one that the card names and that the signatures cover.
create function weft.person_export_text_ok(card jsonb, digests jsonb, kept text) returns boolean
language sql immutable set search_path='' as $$
  select case when card#>'{data,personExportFile}' is null then kept is null
    else kept is not null and octet_length(kept)<=262144 and not coalesce(card->'data' ? 'personExport',false)
      and coalesce(encode(sha256(convert_to(kept,'UTF8')),'hex')=card#>>'{data,personExportFile,digest}'
        and digests->>'person-export.json'=card#>>'{data,personExportFile,digest}',false) end
$$;
revoke all on function weft.person_export_text_ok(jsonb,jsonb,text) from public;
alter table weft.private_plugin_packages add column person_export text,
  add constraint private_plugin_packages_person_export_check
    check (weft.person_export_text_ok(manifest,digests,person_export));

-- One text of the description: its words, or the key of a shared one.
create function weft.person_export_word(said jsonb, words jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select case when jsonb_typeof(said)='string' then words->(said#>>'{}') else said end
$$;
-- One type of the description with the shared words in their places, as a card says it.
create function weft.person_export_entry(entry jsonb, words jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select case when words is null or entry is null then entry else entry
    ||jsonb_strip_nulls(jsonb_build_object('title',weft.person_export_word(entry->'title',words),
      'kept',weft.person_export_word(entry->'kept',words),
      'fields',(select coalesce(jsonb_agg(f||jsonb_strip_nulls(jsonb_build_object(
          'name',weft.person_export_word(f->'name',words),
          'values',(select jsonb_object_agg(v.key,weft.person_export_word(v.value,words)) from jsonb_each(f->'values') v)
        )) order by n),'[]') from jsonb_array_elements(entry->'fields') with ordinality x(f,n)),
      'withheld',(select jsonb_agg(w||jsonb_strip_nulls(jsonb_build_object(
          'name',weft.person_export_word(w->'name',words),'why',weft.person_export_word(w->'why',words)
        )) order by n) from jsonb_array_elements(entry->'withheld') with ordinality x(w,n)))) end
$$;
revoke all on function weft.person_export_word(jsonb,jsonb),weft.person_export_entry(jsonb,jsonb) from public;

-- An update that shows less needs the review of the owner. The text is beside the package, so a
-- package is compared here, and a card without a package where it is stored (0149).
create function weft.keep_person_export() returns trigger
language plpgsql set search_path='' as $$
declare before jsonb:=old.manifest; after jsonb:=new.manifest;
begin
  if old.person_export is not null then
    before:=jsonb_build_object('data',jsonb_build_object('personExport',old.person_export::jsonb)); end if;
  if new.person_export is not null then
    after:=jsonb_build_object('data',jsonb_build_object('personExport',new.person_export::jsonb)); end if;
  if weft.person_export_hides(before,after) and not weft.purpose_weaker_spend(new.company_id,new.plugin_id,'package') then
    raise exception 'erasure_review' using errcode='WPE01';
  end if;
  return new;
end $$;
revoke all on function weft.keep_person_export() from public;
create trigger keep_person_export before update of manifest,person_export on weft.private_plugin_packages
  for each row when (old.manifest is distinct from new.manifest or old.person_export is distinct from new.person_export)
  execute function weft.keep_person_export();

-- One update of a private package has two guards, and it writes the card and the package in either
-- order. Each guard spends the acceptance once and the second one removes it, so it never covers
-- another change. Without a package there is one guard, which removes it at once.
alter table weft.purpose_weaker_accepts add column spent text;
drop function weft.purpose_weaker_spend(uuid,text);
create function weft.purpose_weaker_spend(company uuid, p_plugin text, guard text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  delete from weft.purpose_weaker_accepts a where a.company_id=company and a.plugin_id=p_plugin
    and a.xact=pg_current_xact_id() and (a.spent<>guard or a.spent is null and not exists(
      select from weft.private_plugin_packages k where k.company_id=company and k.plugin_id=p_plugin));
  if found then return true; end if;
  update weft.purpose_weaker_accepts a set spent=guard where a.company_id=company
    and a.plugin_id=p_plugin and a.xact=pg_current_xact_id() and a.spent is null;
  return found;
end $$;
revoke all on function weft.purpose_weaker_spend(uuid,text,text) from public;

-- For the comparison before an update: only who manages the plugins reads it.
create function weft.plugin_person_export(p_id text) returns text
language plpgsql stable security definer set search_path='' as $$
begin
  if not weft.can_manage_plugins(weft.require_full_person()) then
    raise exception 'plugin management right required' using errcode='42501';
  end if;
  return (select person_export from weft.private_plugin_packages
    where company_id=weft.require_company() and plugin_id=p_id);
end $$;
revoke all on function weft.plugin_person_export(text) from public;
grant execute on function weft.plugin_person_export(text) to weft_business;

do $patch$
declare body text; f record; current text;
begin
  for f in select * from (values
    ('purpose_keep_erasure()','or weft.person_export_hides(old.manifest, new.manifest))',
      'or not exists(select from weft.private_plugin_packages k where k.company_id=new.company_id and k.plugin=new.id)
        and weft.person_export_hides(old.manifest, new.manifest))'),
    ('purpose_keep_erasure()','weft.purpose_weaker_spend(new.company_id, new.plugin_id)',
      'weft.purpose_weaker_spend(new.company_id, new.plugin_id, ''card'')'),
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text)',
      'p_approval jsonb, p_consent_digest text)','p_approval jsonb, p_consent_digest text, p_person_export text)'),
    -- What an earlier update of the same transaction left half spent is not for this one.
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text)','perform weft.lock_team(company);',
      'perform weft.lock_team(company);
      delete from weft.purpose_weaker_accepts a where a.company_id=company and a.plugin_id=parsed->>''id'' and a.spent is not null;'),
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text)',
      'then return ''invalid''; end if;','or not weft.person_export_text_ok(parsed,p_digests,p_person_export)
      then return ''invalid''; end if;'),
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text)',
      'review_mode, approval, consent_digest, consented_by, consented_at
      ) values','review_mode, approval, consent_digest, consented_by, consented_at, person_export
      ) values'),
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text)',
      'p_consent_digest, person, pg_catalog.clock_timestamp()','p_consent_digest, person, pg_catalog.clock_timestamp(), p_person_export'),
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text)',
      'consent_digest = excluded.consent_digest,','consent_digest = excluded.consent_digest,
        person_export = excluded.person_export,'),
    ('plugin_upgrade(text,text,jsonb)','perform weft.lock_team(company);',
      'perform weft.lock_team(company);
      delete from weft.purpose_weaker_accepts a where a.company_id=company and a.plugin_id=p_id and a.spent is not null;'),
    ('plugin_upgrade(text,text,jsonb)','if weft.plugin_card_shape(candidate.manifest) is not true',
      'if weft.plugin_card_shape(candidate.manifest) is not true
      or not weft.person_export_text_ok(candidate.manifest,candidate.digests,candidate.person_export)'),
    ('plugin_upgrade(text,text,jsonb)','consent_digest = candidate.consent_digest,',
      'consent_digest = candidate.consent_digest, person_export = candidate.person_export,'),
    -- The lists of a card give no right, so the assistant keeps the Sales card from before them.
    ('assistant_plugin_installation(jsonb)','and p.manifest = p_manifest;',
      'and (p.manifest#-''{data,touches}'')=(p_manifest#-''{data,touches}'');'),
    ('assistant_plugin_read(uuid,jsonb,text,integer,uuid,text[])','and p.manifest = p_manifest',
      'and (p.manifest = p_manifest or p.plugin_id=''com.weft.vendite''
        and (p.manifest#-''{data,touches}'')=(p_manifest#-''{data,touches}''))'),
    -- The export reads each description once, and only a text that is still the signed one.
    ('person_export(uuid[],uuid)','with held as materialized (
    select r.*,p.plugin_id,(select e from jsonb_array_elements(p.manifest#>''{data,personExport,records}'') e
        where p.manifest#>''{data,personExport,version}''=''1'' and e->>''resource''=r.resource limit 1) entry,',
      'with cards as materialized (
    select p.id,p.plugin_id,not c.good damaged,case when not c.good then null
        when k.person_export is null then p.manifest#>''{data,personExport}'' else k.person_export::jsonb end said
      from weft.plugins p left join weft.private_plugin_packages k on k.company_id=p.company_id and k.plugin=p.id
      cross join lateral (select weft.person_export_text_ok(p.manifest,k.digests,k.person_export) good) c
      where p.company_id=weft.require_company()
  ), held as materialized (
    select r.*,p.plugin_id,q.damaged,(select e from jsonb_array_elements(q.said->''records'') e
        where q.said->''version''=''1'' and e->>''resource''=r.resource limit 1) entry,'),
    ('person_export(uuid[],uuid)','join weft.plugins p on p.company_id=weft.require_company() and p.id=r.plugin',
      'join weft.plugins p on p.company_id=weft.require_company() and p.id=r.plugin join cards q on q.id=p.id'),
    ('person_export(uuid[],uuid)','select l.plugin_id,l.resource,l.entry,','select l.plugin_id,l.resource,l.entry,l.damaged,'),
    ('person_export(uuid[],uuid)','select plugin_id,resource,entry,bool_or(made is null) wait,',
      'select plugin_id,resource,entry,damaged,bool_or(made is null) wait,'),
    ('person_export(uuid[],uuid)','group by plugin_id,resource,entry','group by plugin_id,resource,entry,damaged'),
    ('person_export(uuid[],uuid)','''type'',resource,''entry'',entry,','''type'',resource,''damaged'',damaged,
      ''entry'',weft.person_export_entry(entry,(select said->''words'' from cards where cards.plugin_id=types.plugin_id)),')
  ) v(name,needle,replacement) loop
    -- All the changes of one function run together: half of them is not a valid body.
    if current is distinct from f.name then
      if body is not null then execute body; end if;
      current := f.name;
      body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    end if;
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    body := replace(body,f.needle,f.replacement);
  end loop;
  execute body;
end $patch$;

-- An app process from before this migration still installs a package without the file.
create or replace function weft.plugin_private_install(p_card text, p_enable boolean, p_manifest_text text,
  p_digests jsonb, p_publisher_key text, p_package_digest text, p_code_digest text, p_review_mode text,
  p_approval jsonb, p_consent_digest text) returns text
language sql security definer set search_path='' as $$
  select weft.plugin_private_install($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,null)
$$;
revoke all on function weft.plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text) from public;
grant execute on function weft.plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text) to weft_business;
