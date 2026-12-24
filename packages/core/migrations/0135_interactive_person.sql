-- SPDX-License-Identifier: AGPL-3.0-only
-- Who may start an interactive operation, before a contact is known. The document of a plugin
-- screen may not name the contact, because the script of the publisher can read its address.

-- What the rights of a records context ask of the person and of the plugins, whatever the
-- contact is. The contact and its branch are asked in weft.plugin_context_before_access.
create function weft.plugin_records_person(p_person uuid,p_chain text[]) returns boolean
language sql stable set search_path='' as $$
  select cardinality(weft.person_sites(p_person))>0
    and exists(select from weft.person_bundles(p_person) b
      where b.resource='contact' and b.operation='read' and cardinality(b.fields)>0)
    and not exists(select from unnest(p_chain) hop where not exists(select from weft.plugins p
      where p.plugin_id=hop and p.state='enabled' and weft.plugin_records_declared(p.manifest)))
$$;
revoke all on function weft.plugin_records_person(uuid,text[]) from public;

create or replace function weft.plugin_context_rights(
  p_person uuid,p_chain text[],p_operation text,p_target uuid
) returns table(fields text[],revisions uuid[]) language plpgsql stable set search_path='' as $$
begin
  if p_operation='core.plugin.records@1' and p_target=weft.require_company()
    and not weft.record_web_owner(p_person) and exists(
      select from weft.plugins p where p.plugin_id=any(p_chain) and not exists(
        select from jsonb_array_elements(p.manifest#>'{data,grants}') g
        where weft.company_only(p.manifest,g->>'resource')
          and weft.record_type_open(p_person,p,g->>'resource'))) then return; end if;
  if p_operation='core.plugin.records@1' and p_target<>weft.require_company()
    and not weft.plugin_records_person(p_person,p_chain) then return; end if;
  return query select * from weft.plugin_context_before_access($1,$2,$3,$4);
end $$;

-- The interactive operations of one plugin that the role and the branches of the person of this
-- session allow: a role that reads contacts, a branch, the plugin on, and the operation declared
-- in its card. It does not ask whether a contact exists today that the person may read: a role
-- that reads only its own contacts counts before the first one is assigned. The page and each
-- call ask about the one contact. Empty for everybody else, with nothing about the plugin. Nobody
-- can ask it about another person.
create function weft.interactive_person(p_plugin text) returns text[]
language plpgsql stable security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
begin
  if not weft.interactive_open() or not weft.plugin_records_person(viewer,array[p_plugin])
    then return '{}'; end if;
  return array(select (a->>'id')||'@'||(a->>'version')
    from weft.plugins p cross join lateral jsonb_array_elements(p.manifest->'actions') a
    where p.company_id=company and p.plugin_id=p_plugin and p.state='enabled' and a ? 'interactive');
end $$;
revoke all on function weft.interactive_person(text) from public;
grant execute on function weft.interactive_person(text) to weft_business;

create or replace function weft.interactive_issue(
  p_hash bytea, p_plugin text, p_target uuid, p_publisher text, p_action text
) returns boolean language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.require_company();
begin
  if p_target is null or p_target=company or (p_action=any(weft.interactive_person(p_plugin))) is not true
    or weft.plugin_context_issue(p_hash,p_plugin,'core.plugin.records@1',p_target,null,null,p_publisher) is not true
    then return false; end if;
  update weft.plugin_contexts set interactive=p_action where company_id=company and token_hash=p_hash;
  return found;
end $$;
