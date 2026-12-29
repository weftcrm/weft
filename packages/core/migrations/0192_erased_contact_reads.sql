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

-- A sale decision can remove after-sales before the final decision. Keep
-- only the count lost in that purge on its existing review item. Erasure
-- removes those items even when other sales are kept.
alter table weft.purpose_erasure_items add column purged_calendar_copies bigint not null default 0;

-- Only the owner can still consult the evidence of a completed erasure.
-- Capture the last sync count before unlinking the tree. Publish it only to
-- this transaction, after a real owner erasure, including the final keep.
do $patch$
declare
  f record;
  body text;
begin
  for f in select * from (values
    ('record_history_for(text,uuid,uuid)',
     $x$declare result jsonb:=weft.record_history_before_details(p_kind,p_record,p_after); able text[];
begin$x$,
     $x$declare result jsonb; able text[];
begin
  if p_kind='contact' and exists(select from weft.contacts c
      where c.company_id=weft.require_company() and c.id=p_record and c.erased_at is not null)
      and not weft.record_web_owner(weft.require_full_person()) then return null; end if;
  result:=weft.record_history_before_details(p_kind,p_record,p_after);$x$),
    ('decide_purpose_item(uuid,text,text)', 'started boolean; retry boolean;',
      'started boolean; retry boolean; before_purge bigint;'),
    ('decide_purpose_item(uuid,text,text)', '    if not weft.purge_kept_sale(p_item) then',
      $x$    select sum(weft.rights_calendar_copies(t)) into before_purge
      from unnest(weft.erasure_people(e)) t;
    if not weft.purge_kept_sale(p_item) then$x$),
    ('decide_purpose_item(uuid,text,text)',
      $x$    update weft.purpose_erasure_items set outcome='erased', reason=null, note=null,$x$,
      $x$    update weft.purpose_erasure_items set outcome='erased', reason=null, note=null,
      purged_calendar_copies=greatest(0,before_purge-(select sum(weft.rights_calendar_copies(t))
        from unnest(weft.erasure_people(e)) t)),$x$),
    ('person_erase_run(uuid,boolean)', $x$outcome text:='waiting';$x$,
      $x$outcome text:='waiting'; copies bigint;$x$),
    ('person_erase_run(uuid,boolean)', '        perform weft.person_unlink(tree);',
      $x$        if by_owner then
          select sum(weft.rights_calendar_copies(t)) into copies from unnest(tree) t;
          copies:=copies+coalesce((
            select sum(i.purged_calendar_copies)
              from weft.purpose_erasures e join weft.purpose_erasure_items i
                on i.company_id=e.company_id and i.erasure_id=e.id
             where e.company_id=tenant and e.subject_id=root and e.purpose='*' and e.plugin is null
               and i.outcome='erased' and i.kind in ('sale','imported_sale')
          ),0);
        end if;
        perform weft.person_unlink(tree);$x$),
    ('person_erase_run(uuid,boolean)', '      perform weft.person_trace(who,by_owner and who=root);',
      $x$      perform weft.person_trace(who,by_owner and who=root);
      if by_owner and who=root then
        perform set_config('weft.erasure_copies',copies::text,true);
      end if;$x$)
  ) v(name,needle,replacement) loop
    body:=pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if cardinality(string_to_array(body,f.needle))<>2 then
      raise exception 'Unexpected definition of %',f.name;
    end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end
$patch$;
