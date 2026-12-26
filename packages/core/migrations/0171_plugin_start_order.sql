-- SPDX-License-Identifier: AGPL-3.0-only
-- What Weft tells a plugin when an operation starts no longer costs more as the company grows. The
-- planner could ask the expensive questions, for the consent and for the right on a record, inside
-- a join, and then asked them again for every record of the company. The answers do not change.

-- The body of 0142. OFFSET 0 keeps the question inside: it is asked only for the records of an
-- absorbed contact, whatever the statistics say.
create or replace function weft.merged_from(ctx weft.plugin_contexts) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(m.id order by m.id),'[]') from unnest(weft.purpose_tree(ctx.target)) m(id)
    where m.id<>ctx.target and exists(select from (select p,d from weft.record_subjects s
      join weft.plugin_company_records d on d.company_id=s.company_id and d.id=s.record_id
      join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
      where s.company_id=ctx.company_id and s.kind='plugin' and s.subject_id=m.id and s.ended_at is null
        and p.plugin_id=ctx.plugin_chain[cardinality(ctx.plugin_chain)] and p.state='enabled' offset 0) own
      where weft.context_reads(ctx,own.p,own.d))
$$;

-- The body of 0143 with the join of `held` in three steps. Each step is materialized, so its order
-- is the written one and does not depend on the statistics. The key of the proof is then a plain
-- value, and the unique index of the records finds the proof: row security keeps a condition with
-- an operator of jsonb out of an index.
create or replace function weft.interactive_start(p_token bytea,p_plugin text,p_target uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return null; end if;
  select jsonb_build_object('site',c.site_id,'mergedFrom',weft.merged_from(ctx),'proof',held.proof)||case when held.named
      then jsonb_build_object('names',case when shown.contact is not null and shown.site is not null
        and shown.operator is not null then to_jsonb(shown) end)
      else '{}' end into answer
    from weft.contacts c
      cross join lateral (select weft.site_name_for(ctx.person,c.site_id) site,
        weft.person_name_for(ctx.person,ctx.person) operator,
        case when 'name'=any(weft.visible_fields(ctx.person,'contact',c.id,array[c.site_id],c.assignee))
          then c.name end contact) shown
      left join lateral (
        with agreed as materialized (
          select p.id plugin,a->>'purpose' purpose,a ? 'document' and a->'names'='true' named,
            e->>'state' state_type,e->>'proof' proof_type,e#>>'{fields,proofRef}' reference
          from weft.plugins p
          cross join lateral weft.interactive_action(p.manifest,ctx.interactive) a
          cross join lateral (select p.manifest#>'{data,consentEvidence}' e) spec
          where p.company_id=ctx.company_id and p.plugin_id=p_plugin
            and weft.consent_live(p_token,p_plugin,p_target,p_target,a->>'purpose')='yes'
        ), stated as materialized (
          select g.*,state.id state,state.version,state.value->>g.reference proof_key
          from agreed g
          join weft.record_subjects l on l.company_id=ctx.company_id and l.kind='plugin' and l.subject_id=p_target
          join weft.plugin_company_records state on state.company_id=ctx.company_id and state.plugin=g.plugin
            and state.id=l.record_id and state.resource=g.state_type
        )
        select jsonb_build_object('key',proof.record_key,'evidence',evidence) proof,s.named from stated s
          join weft.plugin_company_records proof on proof.plugin=s.plugin and proof.resource=s.proof_type
            and proof.record_key=s.proof_key
          cross join lateral jsonb_build_object('state',s.state,'version',s.version,
            'proof',proof.id,'proofVersion',proof.version) evidence
          where proof.company_id=ctx.company_id and weft.valid_evidence(p_target,s.purpose,evidence)
          order by proof.record_key collate "C",s.state limit 1) held on true
    where ctx.person=weft.require_web_credential() and c.company_id=ctx.company_id and c.id=p_target
      and (weft.plugin_context_for(p_token,ctx.person,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is not null;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
