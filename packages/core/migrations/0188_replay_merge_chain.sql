-- SPDX-License-Identifier: AGPL-3.0-only
-- Hold erasure when any living descendant or ancestor in the merge chain (not
-- only a direct child or parent) is outside weft.erasing_people(subject).
-- Walking strictly down descendants and strictly up ancestors (without
-- branching sideways to siblings) prevents offline rights replay from erasing
-- an ancestor while a deeper living descendant still points into the chain,
-- which would leave a living contact merged under an erased contact and fail
-- applyState with 42501, while still letting an erased leaf sibling complete
-- when its parent is held. Works identically with or without recovery groups
-- and adds no guard_erased exception. The check starts from the contacts the
-- walks found, never from every contact of the company: one erasure calls this
-- function several times for each merged contact. An erased ancestor still
-- holds, because a contact under it cannot be written.

do $patch$
declare
  body text := pg_get_functiondef('weft.rights_modules(uuid)'::regprocedure);
  needle_cte text := '  with imported_seed as (';
  replace_cte text := $x$  with recursive down_tree(id) as (
    select $1
    union
    select c.id from weft.contacts c join down_tree d
      on c.company_id=weft.require_company() and c.merged_into=d.id
  ), up_tree(id, parent) as (
    select id, merged_into from weft.contacts
      where company_id=weft.require_company() and id=$1
    union
    select c.id, c.merged_into from weft.contacts c join up_tree u
      on c.company_id=weft.require_company() and c.id=u.parent
  ), imported_seed as ($x$;
  needle_merge text := $x$    select 'merge' module from weft.contacts
      where (merged_into=$1 and not id=any(weft.erasing_people($1)))
        or (id=$1 and not merged_into=any(weft.erasing_people($1)))$x$;
  replace_merge text := $x$    select 'merge' module
      from (select id, false above from down_tree union all select id, true from up_tree) t
      join weft.contacts c on c.company_id=weft.require_company() and c.id=t.id
      where (t.above or c.erased_at is null) and not c.id=any(weft.erasing_people($1))$x$;
begin
  if (length(body)-length(replace(body,needle_cte,'')))/length(needle_cte)<>1 then
    raise exception 'Unexpected CTE in rights_modules(uuid)';
  end if;
  if (length(body)-length(replace(body,needle_merge,'')))/length(needle_merge)<>1 then
    raise exception 'Unexpected merge check in rights_modules(uuid)';
  end if;
  body := replace(body, needle_cte, replace_cte);
  body := replace(body, needle_merge, replace_merge);
  execute body;
end $patch$;

-- The owner's list left the merge check out, so a held request read as free of
-- holds. Say it: a confirmation takes every merged contact, the living one that
-- was separated after the backup too. Once the owner confirmed exactly these
-- contacts, the merge is no longer what the request waits for.
do $patch$
declare
  body text := pg_get_functiondef('weft.open_rights()'::regprocedure);
  needle text := $x$ m where m<>'merge' order by 1$x$;
begin
  if (length(body)-length(replace(body,needle,'')))/length(needle)<>1 then
    raise exception 'Unexpected merge filter in open_rights()';
  end if;
  execute replace(body, needle, $x$ m
        where m<>'merge' or not exists(select from weft.purpose_erasures e
          where e.company_id=weft.require_company() and e.subject_id=c.id
            and e.purpose='*' and e.people=p.tree) order by 1$x$);
end $patch$;
