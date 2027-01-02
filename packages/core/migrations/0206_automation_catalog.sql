-- SPDX-License-Identifier: AGPL-3.0-only
-- A catalog read cannot issue or prune a transaction proof. Check the full
-- web session, owner role and all choices in the same statement snapshot.
create function weft.automation_catalog(p_token text, p_person uuid, p_contact uuid)
returns table (plugin text, "pluginRevision" uuid, action text, resource text, trigger text)
language plpgsql stable security definer set search_path = '' as $$
declare
  candidate weft.automation_rules;
  item record;
begin
  candidate.company_id := weft.require_company();
  candidate.contact_id := p_contact;
  if weft.session_standing(p_token) is distinct from 'full' or not exists (
    select from weft_auth.sessions s
      join weft.user_roles u on u.user_id=s.user_id
      join weft.roles r on r.company_id=u.company_id and r.id=u.role_id
      where s.token=p_token and s.signing_request is null and s.user_id=p_person
        and u.company_id=candidate.company_id and r.ready_key='owner'
        and not exists (select from weft.session_proofs proof
          where proof.xact=pg_catalog.pg_current_xact_id_if_assigned()
            and (proof.session_id is distinct from s.id or proof.credential<>'web'))
  ) then
    raise exception 'owner required' using errcode='42501';
  end if;

  -- All daily times have the same declaration and access rules. Use one
  -- valid UTC time for the check and return the schedule kind to the caller.
  foreach trigger in array array['core.contact.status_changed@1',
      'core.contact.activity_completed@1','every5m','daily'] loop
    candidate.trigger_ref := case when trigger='daily' then '00:00Z' else trigger end;
    if not weft.automation_access(candidate,p_person) then continue; end if;
    for item in
      select p.id,p.plugin_id,p.context_revision,a->>'id' || '@' || (a->>'version') as ref,t.name
        from weft.plugins p
        cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'actions') a
        cross join lateral pg_catalog.jsonb_array_elements_text(p.manifest#>'{data,adds,recordTypes}') t(name)
        where p.company_id=candidate.company_id and p.state='enabled'
          and a->>'risk'='internal_write'
    loop
      candidate.installation := item.id;
      candidate.plugin_revision := item.context_revision;
      candidate.action_ref := item.ref;
      candidate.resource := item.name;
      if weft.automation_declared(candidate) then
        plugin := item.plugin_id;
        "pluginRevision" := item.context_revision;
        action := item.ref;
        resource := item.name;
        return next;
      end if;
    end loop;
  end loop;
end $$;
revoke all on function weft.automation_catalog(text,uuid,uuid) from public;
grant execute on function weft.automation_catalog(text,uuid,uuid) to weft_business;

-- A preview never authorizes a write. Lock in the same order as 0205 and
-- refuse even a compatible replacement of the plugin since the preview.
create function weft.automation_create(p_definition jsonb, p_revision uuid) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform weft.automation_owner();
  perform from weft.plugins p where p.company_id=weft.require_company()
    and p.plugin_id=p_definition->>'plugin' and p.context_revision=p_revision for share;
  if not found then return null; end if;
  return weft.automation_change('create',p_definition,null,null,null);
end $$;
revoke all on function weft.automation_create(jsonb,uuid) from public;
grant execute on function weft.automation_create(jsonb,uuid) to weft_business;
