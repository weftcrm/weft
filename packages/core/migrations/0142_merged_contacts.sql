-- SPDX-License-Identifier: AGPL-3.0-only
-- Tells a job of a contact which contacts were merged into it. Their records stay on their own
-- contact, so without this a plugin that writes the contact in its values finds a stranger there.

-- What records.read and records.series give in this context: the card reads the type, no erasure
-- stops it and weft.company_link gives a path to the record. An interactive operation also has to name
-- the type in `linked`, and the record must belong to the contact alone.
create function weft.context_reads(ctx weft.plugin_contexts,card weft.plugins,d weft.plugin_company_records) returns boolean
language sql stable set search_path='' as $$
  select exists(select from unnest(array['record_key','label','value','version']) f
      where weft.company_declared(card.manifest,d.resource,'read',array[f]))
    and (ctx.interactive is null or (weft.interactive_alone(d.id,ctx.target) and
      weft.interactive_scope(card.manifest,weft.interactive_action(card.manifest,ctx.interactive),d.resource)='linked') is true)
    and not weft.purpose_stopped(card.id,d.resource,weft.purpose_subjects(d.id)||ctx.target)
    and weft.company_link(ctx.person,d.id,false) is not null
$$;
revoke all on function weft.context_reads(weft.plugin_contexts,weft.plugins,weft.plugin_company_records) from public;

-- The contacts merged into the one of the context, at every level, that own a record this job can
-- read. The list never names a contact whose records stay closed, and a record that opens never
-- has an owner that the list leaves out.
create function weft.merged_from(ctx weft.plugin_contexts) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(m.id order by m.id),'[]') from unnest(weft.purpose_tree(ctx.target)) m(id)
    where m.id<>ctx.target and exists(select from weft.record_subjects s
      join weft.plugin_company_records d on d.company_id=s.company_id and d.id=s.record_id
      join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
      where s.company_id=ctx.company_id and s.kind='plugin' and s.subject_id=m.id and s.ended_at is null
        and p.plugin_id=ctx.plugin_chain[cardinality(ctx.plugin_chain)] and p.state='enabled' and weft.context_reads(ctx,p,d))
$$;
revoke all on function weft.merged_from(weft.plugin_contexts) from public;

-- The start of an ordinary records job. One statement asks the context again and reads the list, so
-- both hold at the same moment. Null without a live context. A job of the company gets no contact.
create function weft.plugin_records_start(p_token bytea,p_plugin text,p_target uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare viewer uuid:=weft.require_full_person();
begin
  return (select jsonb_build_object('mergedFrom',weft.merged_from(ctx))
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
  execute replace(src,needle,needle||$x$'mergedFrom',weft.merged_from(ctx),$x$);
end $patch$;
