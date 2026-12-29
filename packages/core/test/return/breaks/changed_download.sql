-- SPDX-License-Identifier: AGPL-3.0-only
-- A deliberate break, used only by the return rehearsal: the signature stays, but the new body
-- asks for something only a newer program would send. The catalogs show only a new body, so only
-- the previous program itself, reading a file, can find it.
do $break$
declare
  definition text := pg_catalog.pg_get_functiondef(
    'weft.contact_file_download(uuid,uuid)'::pg_catalog.regprocedure);
begin
  execute pg_catalog.regexp_replace(
    definition,
    'AS \$function\$.*\$function\$',
    'AS $function$ begin raise exception ''The program did not say why it reads the file''; end $function$');
end
$break$;
