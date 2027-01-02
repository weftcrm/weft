-- SPDX-License-Identifier: AGPL-3.0-only
-- Preserve the existing functions' contracts, ownership and ACLs.
do $$
declare patch record; src text;
begin
  for patch in select * from (values
    -- A deleted record cannot be delivered. The worker will skip it before
    -- considering any prior recipient, just as it would under the service.
    ('service_successor', $old$  return weft.automation_access(saved,person)$old$,
      $new$  if saved.contact_id is null and item is not null and not exists(
    select from weft.records d where d.company_id=r.company_id and d.id=item and d.data is not null
  ) then return true; end if;
  return weft.automation_access(saved,person)$new$),
    -- Only a person retrying the same field after their failed write can
    -- use the ordinary corrected-value path. Never redirect a blocked write
    -- to the new field merely because a person accepted the handover.
    ('automation_change', $old$  elsif requested='service' or (requested='assign' and r.service_block is not null) then$old$,
      $new$  elsif requested='assign' and r.service_block is not null and old_service is null
      and r.service_hold is null and r.paused and r.last_result='conflict'
      and r.action_ref='core.contact.custom_value_changed@1' then
    select h.occurrence into retry_occurrence from weft.service_pending(r) p
      join weft.automation_results h on h.company_id=r.company_id and h.rule_id=r.id
        and h.occurrence=p.seq::text and h.paused_seq=retry_from and h.at_time=r.last_at
      join weft.automation_revisions v on v.company_id=h.company_id and v.rule_id=h.rule_id and v.number=h.number
      where h.outcome='conflict' and h.service_id is null and p.payload->>'fieldId'=r.value->>'fieldId'
        and v.definition->'value'<>r.value;
  elsif requested='service' or (requested='assign' and r.service_block is not null) then$new$),
    -- The service_hidden branch has already checked every source. Keep
    -- the exact receipt check for a record, independent of succession.
    ('automation_list', $old$      if not (item->'choices' @> jsonb_build_array(jsonb_build_object('id',viewer))) then
        item := item || jsonb_build_object('name','','history','[]'::jsonb,
          'result',null,'at',null,'resultVersion',null);
      elsif item->>'trigger'$old$, $new$      if item->>'trigger'$new$),
    ('automation_register', $old$    if not (r->'choices' @> jsonb_build_array(jsonb_build_object('id',viewer))) then$old$,
      $new$    if not (r->'choices' @> jsonb_build_array(jsonb_build_object('id',viewer)))
      and not exists(select from weft.automation_revisions v where v.company_id=weft.require_company()
        and v.rule_id=(r->>'id')::uuid and v.definition->>'service_id' is not null) then$new$)
  ) changes(signature, old_part, new_part) loop
    src := pg_get_functiondef(('weft.'||patch.signature)::regproc);
    if cardinality(string_to_array(src,patch.old_part))<>2 then
      raise exception 'unexpected definition of %',patch.signature;
    end if;
    execute replace(src,patch.old_part,patch.new_part);
  end loop;
end $$;
