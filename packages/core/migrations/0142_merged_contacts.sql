-- SPDX-License-Identifier: AGPL-3.0-only
-- Tells a job of a contact which contacts were merged into it. Their records stay on their own
-- contact, so without this a plugin that writes the contact in its values finds a stranger there.

-- The contacts merged into this one, at every level. A contact in a branch that the person does not
-- have stays out with all that was merged into it, as in the copy of the personal data.
create function weft.merged_from(viewer uuid,contact uuid) returns jsonb
language sql stable set search_path='' as $$
  with recursive merged(id) as (
    select $2
    union
    select c.id from merged m join weft.contacts c on c.merged_into=m.id
      where c.company_id=weft.current_company_id() and c.site_id=any(weft.person_sites($1))
  ) select coalesce(jsonb_agg(id order by id) filter (where id<>$2),'[]') from merged
$$;
revoke all on function weft.merged_from(uuid,uuid) from public;

-- The start of an ordinary records job. One statement asks the context again and reads the list, so
-- both hold at the same moment. Null without a live context. A job of the company gets no contact.
create function weft.plugin_records_start(p_token bytea,p_plugin text,p_target uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare viewer uuid:=weft.require_full_person();
begin
  return (select jsonb_build_object('mergedFrom',weft.merged_from(viewer,p_target))
    from weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp()) ctx
    where ctx.id is not null);
end $$;
revoke all on function weft.plugin_records_start(bytea,text,uuid) from public;
grant execute on function weft.plugin_records_start(bytea,text,uuid) to weft_business;

-- An interactive operation gets the list with the rest of its start. Weft asks for the whole start
-- again at the end, so a merge or a separation during the job saves nothing.
do $patch$
declare
  src text:=pg_get_functiondef('weft.interactive_start(bytea,text,uuid)'::regprocedure);
  needle text:=$x$jsonb_build_object('site',c.site_id,$x$;
begin
  if (length(src)-length(replace(src,needle,'')))/length(needle)<>1 then
    raise exception 'Unexpected text in interactive_start';
  end if;
  execute replace(src,needle,needle||$x$'mergedFrom',weft.merged_from(ctx.person,p_target),$x$);
end $patch$;
