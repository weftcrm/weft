-- SPDX-License-Identifier: AGPL-3.0-only
-- Printing the same bytes again reuses their row, which kept its place behind
-- prints made in between. Remember when it was last printed, without touching
-- the publication the row and the paper acceptance rules rely on.
alter table weft.quote_prints add column reprinted_at timestamptz;

do $patch$
declare
  body text;
  patch record;
begin
  for patch in select * from (values
    -- A published print changes in this one column only.
    ('quote_prints_fixed()', 'if old.published_at is not null or new.published_at is null',
      $x$if old.published_at is not null and new.reprinted_at is not null
      and (to_jsonb(new) - 'reprinted_at') = (to_jsonb(old) - 'reprinted_at') then
    return new;
  end if;
  if old.published_at is not null or new.published_at is null$x$),
    ('quote_print_publish_open(uuid,uuid,uuid)',
      '    if not found and not exists (',
      $x$    if not found then
      update weft.quote_prints p set reprinted_at = pg_catalog.clock_timestamp()
       where p.company_id = company and p.id = p_print and p.published_at is not null;
    end if;
    if not found and not exists ($x$),
    -- Every list, choice and email reads the last time a print was made.
    ('quote_prints_for(uuid)', 'p.template_version, p.published_at',
      'p.template_version, coalesce(p.reprinted_at, p.published_at)'),
    ('quote_prints_for(uuid)', 'order by p.published_at desc',
      'order by coalesce(p.reprinted_at, p.published_at) desc'),
    ('quote_print_row(uuid,uuid)', 'p.template_version, p.published_at',
      'p.template_version, coalesce(p.reprinted_at, p.published_at)'),
    ('quote_sheet_choices(uuid)', 'p.id, p.published_at,',
      'p.id, coalesce(p.reprinted_at, p.published_at),'),
    ('quote_sheet_choices(uuid)', 'order by p.published_at desc',
      'order by coalesce(p.reprinted_at, p.published_at) desc'),
    ('quote_email_view(uuid)', 'order by p.published_at desc',
      'order by coalesce(p.reprinted_at, p.published_at) desc')
  ) as patches(signature, needle, replacement) loop
    body := pg_get_functiondef(('weft.' || patch.signature)::regprocedure);
    if array_length(string_to_array(body, patch.needle), 1) <> 2 then
      raise exception 'Unexpected definition of %', patch.signature;
    end if;
    execute replace(body, patch.needle, patch.replacement);
  end loop;
end $patch$;
