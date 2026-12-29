-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep direct reads in step with the directory. The retained row belongs to
-- privacy processing and must not expose contact metadata or a status by ID.
do $patch$
declare
  reader regprocedure;
  body text;
  lookup constant text := 'c.id = p_contact and c.merged_into is null;';
begin
  foreach reader in array array[
    'weft.contact_for(uuid)'::regprocedure,
    'weft.contact_status_for(uuid)'::regprocedure,
    'weft.contact_status_changes_for(uuid)'::regprocedure,
    'weft.contact_activities_for(uuid,uuid,text)'::regprocedure,
    'weft.contact_relations_for(uuid,text,uuid)'::regprocedure,
    'weft.contact_merges_for(uuid)'::regprocedure
  ] loop
    body := pg_get_functiondef(reader);
    if cardinality(string_to_array(body, lookup)) <> 2 then
      raise exception 'Unexpected contact lookup in %', reader;
    end if;
    execute replace(body, lookup, 'c.id = p_contact and c.merged_into is null and c.erased_at is null;');
  end loop;
end
$patch$;
