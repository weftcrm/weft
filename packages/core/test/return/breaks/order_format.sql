-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: an order asked for by its revision has its
-- lines in another shape. The catalogs show a new body and nothing else, and the latest order still
-- reads well.
do $break$
declare
  definition text := pg_catalog.pg_get_functiondef('weft.order_for(uuid,uuid)'::pg_catalog.regprocedure);
  needle text := 'return view;';
begin
  if pg_catalog.array_length(pg_catalog.string_to_array(definition, needle), 1) is distinct from 2 then
    raise exception 'This deliberate break no longer fits weft.order_for: adapt it';
  end if;
  execute pg_catalog.replace(definition, needle, $new$if p_revision is not null and view->'document' is not null then
    return jsonb_set(view, '{document,lines}', jsonb_build_object('items', view#>'{document,lines}'));
  end if;
  return view;$new$);
end
$break$;
