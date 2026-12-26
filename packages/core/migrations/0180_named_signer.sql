-- SPDX-License-Identifier: AGPL-3.0-only
alter table weft.companies add column named_signer_only boolean not null default false;

insert into weft_meta.actions
  (action_id,action_version,target_kind,allow_system,keep_days,grant_resource,grant_operation,grant_fields,changes_team)
values ('core.catalog.signer_rule_changed',1,'catalog','{}',365,'catalog','update','{regime}',true);

create function weft.signer_rule() returns boolean language plpgsql stable security definer set search_path='' as $$
begin
  perform weft.require_web_credential();
  if weft.quote_rule(null) is null then return null; end if;
  return (select named_signer_only from weft.companies where id=weft.require_company());
end $$;
revoke all on function weft.signer_rule() from public;
grant execute on function weft.signer_rule() to weft_business;

create function weft.signer_rule_change(p_call uuid,p_only boolean) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.team_effect(p_call,'core.catalog.signer_rule_changed','catalog',weft.require_company());
  prior boolean := weft.signer_rule();
  kept text[];
begin
  if prior is null then raise exception 'Sales settings grant required' using errcode='42501'; end if;
  if not weft.quote_sales_on() then raise exception 'Sales is off' using errcode='55000'; end if;
  update weft.companies set named_signer_only=p_only where id=tenant;
  kept := array[prior::text,p_only::text];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;
revoke all on function weft.signer_rule_change(uuid,boolean) from public;
grant execute on function weft.signer_rule_change(uuid,boolean) to weft_business;

-- Options are only a convenience. The same live check covers number selection,
-- starting a request and rechecking an open request at confirmation.
do $patch$
declare c record; body text;
begin
  for c in select * from (values
    ('quote_sign_problem(uuid,uuid,integer,uuid,uuid)',
      'if p_signer is null then return null; end if;',
      $q$if p_signer is null then return null; end if;
  if p_signer <> q.contact_id and (select named_signer_only from weft.companies where id=tenant) then
    return 'signer';
  end if;$q$),
    ('quote_sign_options(uuid)',
      'and (k.id = q.contact_id or exists',
      'and (k.id=q.contact_id or not (select named_signer_only from weft.companies where id=tenant))
       and (k.id = q.contact_id or exists')
  ) as v(fn,was,now) loop
    body := pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if array_length(string_to_array(body,c.was),1) is distinct from 2 then
      raise exception '% does not contain the text to replace once: %',c.fn,c.was; end if;
    execute replace(body,c.was,c.now);
  end loop;
end $patch$;
