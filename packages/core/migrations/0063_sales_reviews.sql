-- SPDX-License-Identifier: AGPL-3.0-only
insert into weft_meta.assistant_reviews(tool,action_id) values
  ('quote.cancel','core.quote.cancelled'),
  ('quote.line_remove','core.quote_line.removed'),
  ('catalog.price_set','core.catalog.price_set'),
  ('catalog.regime_select','core.catalog.regime_selected'),
  ('catalog.numbering_set','core.catalog.numbering_changed'),
  ('catalog.quote_rule_set','core.catalog.quote_rule_changed'),
  ('order.create','core.order.created'),
  ('order.revise','core.order.revised');

-- Revision one copies the signed quote verbatim. Later revisions may
-- carry its terms forward, but a newly priced line would also receive
-- the signed document discount. Check the immutable revision selected by
-- the writer before admitting that change, even for a bound confirmation.
create function weft.order_revision_input(p_quote uuid,p_previous uuid,p_change jsonb)
returns jsonb language plpgsql stable set search_path='' as $$
begin
  if p_previous is not null and p_change->>'priceId' is not null
     and (weft.current_proof()).credential is distinct from 'web'
     and weft.quote_accept_allowed(p_quote) and exists (
       select from weft.order_revisions r
       where r.quote_id=p_quote and r.id=p_previous
         and (r.document->>'discountBps')::integer is distinct from 0
     ) then
    raise exception 'assistant_excluded' using errcode='42501', detail='discount_web_only';
  end if;
  return weft.order_change_input(p_change);
end $$;
revoke all on function weft.order_revision_input(uuid,uuid,jsonb) from public;

-- Resolve tied won stages in the same order as the reviewed follow.
CREATE OR REPLACE FUNCTION weft.order_write(p_call uuid, p_quote uuid, p_previous uuid, p_change jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company uuid := weft.team_effect(p_call, case when p_previous is null then 'core.order.created'
      else 'core.order.revised' end, 'quote', p_quote,
      jsonb_build_object('quote', p_quote, 'previous', p_previous, 'change', weft.order_revision_input(p_quote, p_previous, p_change)));
    source weft.quotes%rowtype;
    saved weft.order_revisions%rowtype;
    next_revision integer := 1;
    won uuid;
    current_stage uuid;
    move_seq integer;
    changed jsonb;
    kept text[];
  begin
    if not weft.order_sales_on() then raise exception 'Sales is off' using errcode = '55000'; end if;
    select * into source from weft.quotes where id=p_quote for update;
    if not found or not weft.quote_accept_allowed(p_quote) then
      raise exception 'quote access required' using errcode = '42501';
    end if;
    if p_previous is not null then
      select revision+1 into next_revision from weft.order_revisions
        where company_id=company and quote_id=p_quote and id=p_previous;
      if not found then raise exception 'invalid revision' using errcode = '22023'; end if;
    elsif source.deal_id is not null then
      select s.id, d.stage_id into won, current_stage from weft.deal_stages s join weft.deals d on d.company_id=s.company_id
        where d.id=source.deal_id and s.type='won'
        order by (s.id=d.stage_id) desc, s.top desc, s.position, s.id limit 1 for update of d;
      if not found then raise exception 'won stage required' using errcode = '22023'; end if;
      -- The deal row is locked until the follow commits. Reserve the same
      -- sequence as deal_move and require that move at commit, except on a no-op.
      if current_stage <> won then
        select coalesce(pg_catalog.max(m.seq),0)+1 into move_seq
          from weft.deal_moves m where m.deal_id=source.deal_id;
      end if;
    end if;
    insert into weft.order_revisions(company_id,quote_id,revision,document,won_deal,won_seq)
      values(company,p_quote,next_revision,p_change,
        case when move_seq is not null then source.deal_id end,move_seq) returning * into saved;
    kept := array[saved.id::text, saved.number, saved.revision::text];
    if p_previous is not null then
      if p_change->>'remove' is not null then
        select l.value into changed from weft.order_revisions r
          cross join lateral pg_catalog.jsonb_array_elements(r.document->'lines') l
         where r.id=p_previous and (l.value->>'id')::uuid=(p_change->>'remove')::uuid;
        kept := kept || array['removed',changed::text];
      else
        kept := kept || array['added',(saved.document->'lines'->-1)::text];
      end if;
    end if;
    update weft.team_effects set previous=kept where id=p_call;
    return kept || array[source.contact_id::text, source.deal_id::text, won::text];
  end
  $$;

-- Called under the team lock at request, decision and effect time. The
-- wire input, writer arguments and display values have different shapes.
create function weft.review_catalog(p_action text,p_target uuid,p_input jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  company uuid := weft.require_company();
  args jsonb;
  details jsonb;
  revision jsonb;
  amount bigint;
  prior text;
  series jsonb;
begin
  if not weft.catalog_can_read() or
     (p_action <> 'core.catalog.price_set' and p_target is distinct from company) then
    raise exception 'catalog unavailable' using errcode='42501';
  end if;
  if p_action='core.catalog.price_set' then
    amount := (p_input->>'amountMinor')::bigint;
    if amount is null or amount not between 0 and 999999999999 or p_input is distinct from
      jsonb_build_object('listId',(p_input->>'listId')::uuid,'variantId',p_target,'amountMinor',amount::text)
    then raise exception 'invalid price' using errcode='22023'; end if;
    args := jsonb_build_object('list',(p_input->>'listId')::uuid,'variant',p_target,'amount',amount);
    perform from weft.prices where variant_id=p_target and price_list_id=(args->>'list')::uuid for update;
    select jsonb_build_object('price',jsonb_build_object('list',l.name,'currency',l.currency,
        'product',p.name,'variant',v.name,'included',l.vat_included,
        'old',pr.amount_minor::text,'amount',amount::text)),
      jsonb_build_array(to_jsonb(l),l.xmin::text,to_jsonb(v),to_jsonb(p),to_jsonb(pr),pr.xmin::text)
      into strict details,revision
      from weft.product_variants v join weft.products p on p.id=v.product_id
        cross join weft.price_lists l
        left join weft.prices pr on pr.price_list_id=l.id and pr.variant_id=p_target
      where v.id=p_target and l.id=(args->>'list')::uuid for share of v,p,l;
  elsif p_action='core.catalog.regime_selected' then
    if p_input is distinct from jsonb_build_object('regimeId',p_input->>'regimeId') then
      raise exception 'invalid regime' using errcode='22023';
    end if;
    args := jsonb_build_object('regime',p_input->>'regimeId');
    select regime_id into prior from weft.tax_regime_selection where company_id=company for share;
    select jsonb_build_object('regime',jsonb_build_object('old',prior,'next',d.regime_id,
        'verified',r.verified)), jsonb_build_array(to_jsonb(d),p.manifest)
      into strict details,revision from weft.tax_regime_documents d
      join weft.plugins p using(company_id,plugin_id)
      join weft.tax_regimes() r using(plugin_id,regime_id)
      where d.regime_id=args->>'regime' and p.state='enabled' for share of d,p;
  elsif p_action='core.catalog.numbering_changed' then
    args := jsonb_build_object('quote_prefix',p_input->>'quotePrefix','order_prefix',p_input->>'orderPrefix',
      'quote_template',p_input->>'quoteTemplate','order_template',p_input->>'orderTemplate');
    if p_input is distinct from jsonb_build_object('quotePrefix',args->>'quote_prefix','orderPrefix',args->>'order_prefix',
        'quoteTemplate',args->>'quote_template','orderTemplate',args->>'order_template')
      or not weft.document_prefix_valid(args->>'quote_prefix') or not weft.document_prefix_valid(args->>'order_prefix')
      or weft.document_key(args->>'quote_prefix')=weft.document_key(args->>'order_prefix')
      or not weft.document_template_valid(args->>'quote_template') or not weft.document_template_valid(args->>'order_template')
    then raise exception 'invalid numbering' using errcode='22023'; end if;
    perform from weft.document_series where company_id=company order by kind for share;
    select jsonb_build_object('quotePrefix',q.prefix,'quoteTemplate',q.template,
      'orderPrefix',o.prefix,'orderTemplate',o.template) into series
      from weft.document_series_of(company,'quote') q cross join weft.document_series_of(company,'order') o;
    details := jsonb_build_object('numbering',jsonb_build_object('old',series,
      'next',p_input || jsonb_build_object('quotePrefix',weft.document_trim(args->>'quote_prefix'),
        'orderPrefix',weft.document_trim(args->>'order_prefix'))));
  elsif p_action='core.catalog.quote_rule_changed' then
    prior := weft.quote_rule(null);
    if prior is null then raise exception 'rule unavailable' using errcode='42501'; end if;
    if p_input->>'rule' is null or p_input->>'rule' not in ('none','before_tax','after_tax')
      or p_input is distinct from jsonb_build_object('rule',p_input->>'rule')
    then raise exception 'invalid rule' using errcode='22023'; end if;
    args := p_input;
    details := jsonb_build_object('rule',jsonb_build_object('old',prior,'next',args->>'rule'));
  else
    raise exception 'unsupported review' using errcode='42501';
  end if;
  return jsonb_build_object('steps',jsonb_build_array(weft.review_step(null,p_action,p_target,args)),
    'view',details || jsonb_build_object('contacts','[]'::jsonb),'revision',revision);
end $$;
revoke all on function weft.review_catalog(text,uuid,jsonb) from public;

create function weft.review_line_change(p_action text,p_target uuid,p_input jsonb,tax jsonb)
returns jsonb language plpgsql set search_path='' as $$
declare
  q weft.quotes;
  prior weft.order_revisions;
  buyer jsonb;
  source jsonb;
  proposed jsonb;
  change jsonb := p_input->'change';
  args jsonb;
  revision jsonb;
  removed uuid;
  price uuid;
  item jsonb;
begin
  select * into strict q from weft.quotes where id=p_target for update;
  if not weft.quote_accept_allowed(q.id) then
    raise exception 'quote unavailable' using errcode='42501';
  end if;
  select jsonb_build_object('id',c.id,'name',c.name,
      'status',jsonb_build_object('label',s.label,'readyKey',s.ready_key)),
    jsonb_build_array(to_jsonb(c),to_jsonb(s),to_jsonb(q)) into strict buyer,revision
    from weft.contacts c join weft.contact_statuses s on s.id=c.status_id
    where c.id=q.contact_id and weft.grant_covers(weft.require_person(),'contact','read','{name,status}',
      c.id,array[c.site_id],c.assignee) for share of c,s;
  if p_action='core.quote_line.removed' then
    removed := (p_input->>'lineId')::uuid;
    if q.status<>'draft' or removed is null or p_input is distinct from jsonb_build_object('lineId',removed)
    then raise exception 'invalid removal' using errcode='22023'; end if;
    perform from weft.quote_lines l where l.quote_id=q.id order by l.id for share;
    source := weft.quote_document_for(q.id);
    args := jsonb_build_object('line',removed);
    proposed := weft.order_amend(source,tax,jsonb_build_object('remove',removed),q.id);
  else
    select * into strict prior from weft.order_revisions where quote_id=q.id order by weft.order_revisions.revision desc limit 1 for share;
    if q.status<>'accepted' or tax is null or tax->>'currency' is distinct from prior.document#>>'{tax,currency}'
      or p_input is distinct from jsonb_build_object('previous',prior.id,'change',change)
      or jsonb_typeof(change) is distinct from 'object'
    then raise exception 'invalid revision' using errcode='22023'; end if;
    perform weft.order_revision_input(q.id,prior.id,change);
    removed := (change->>'remove')::uuid;
    price := (change->>'priceId')::uuid;
    if removed is not null then
      if change is distinct from jsonb_build_object('remove',removed) then
        raise exception 'invalid removal' using errcode='22023';
      end if;
    elsif change is distinct from jsonb_build_object('kind',change->>'kind','priceId',price,
      'category',change->>'category','discountBps',0,'body',change->>'body','quantity',(change->>'quantity')::integer)
    then raise exception 'invalid line' using errcode='22023'; end if;
    source := prior.document;
    revision := revision || to_jsonb(prior);
    if q.deal_id is not null then
      revision := revision || jsonb_build_array((select d.stage_id from weft.deals d
        where d.id=q.deal_id for share));
    end if;
    args := p_input || jsonb_build_object('quote',q.id);
    if price is not null then
      if not weft.catalog_can_read() then raise exception 'catalog unavailable' using errcode='42501'; end if;
      select jsonb_build_object('product',p.name,'variant',v.name,'list',l.name) into strict item
        from weft.prices pr join weft.price_lists l on l.id=pr.price_list_id
        join weft.product_variants v on v.id=pr.variant_id join weft.products p on p.id=v.product_id
        where pr.id=price for share;
    end if;
  end if;
  -- Freeze price-list revisions even for equal totals. The preview uses
  -- the same arithmetic as the insert trigger, never its generated identity.
  revision := revision || jsonb_build_array((select jsonb_agg(locked.data order by locked.id)
    from (select p.id,jsonb_build_array(to_jsonb(p),p.xmin::text,to_jsonb(l),l.xmin::text) as data
      from weft.prices p join weft.price_lists l on l.id=p.price_list_id
      where p.id=price or p.id in (select (x->>'price_id')::uuid from jsonb_array_elements(source->'lines') x)
      order by p.id for share of p,l) locked));
  if p_action='core.order.revised' then
    proposed := weft.order_amend(source,tax,change,q.id);
    if removed is null then proposed := proposed #- '{lines,-1,id}'; end if;
  end if;
  return jsonb_build_object('steps',jsonb_build_array(weft.review_step(null,p_action,q.id,args)),
    'revision',revision,'view',jsonb_build_object('title',q.title,'number',coalesce(prior.number,q.number),
      'revision',coalesce(prior.revision,q.revision),'contacts',jsonb_build_array(buyer),
      'document',source,'proposed',proposed,'removed',removed,'item',item));
end $$;
revoke all on function weft.review_line_change(text,uuid,jsonb,jsonb) from public;

alter function weft.review_plan(text,uuid,jsonb,uuid) rename to review_core_plan;
create function weft.review_plan(p_action text,p_target uuid,p_input jsonb,p_origin uuid)
returns jsonb language plpgsql set search_path='' set timezone='UTC' as $$
declare
  company uuid := weft.require_company();
  tax jsonb;
  selection jsonb;
  plan jsonb;
  part jsonb;
begin
  if p_action !~ '^core[.](catalog|quote|quote_line|order)[.]' then
    return weft.review_core_plan(p_action,p_target,p_input,p_origin);
  end if;
  if not weft.assistant_sales_enabled() or
     (p_action like 'core.order.%' and not weft.order_sales_on()) or
     (p_action not in ('core.catalog.regime_selected','core.catalog.price_set') and not weft.quote_sales_on())
  then raise exception 'Sales unavailable' using errcode='42501'; end if;
  select to_jsonb(s) into selection from weft.tax_regime_selection s where company_id=company for share;
  tax := weft.document_tax_snapshot(company,statement_timestamp());
  if p_action in ('core.quote.cancelled','core.order.created') then
    if p_action='core.order.created' and tax is null then
      raise exception 'tax unavailable' using errcode='42501';
    end if;
    plan := weft.review_core_plan(p_action,p_target,p_input,p_origin);
  else
    if p_action in ('core.quote_line.removed','core.order.revised') then
      part := weft.review_line_change(p_action,p_target,p_input,tax);
    else
      part := weft.review_catalog(p_action,p_target,p_input);
    end if;
    plan := jsonb_build_object('steps',part->'steps','input',p_input,'snapshot',jsonb_build_object(
      'label',(select label from weft.assistant_connections where id=p_origin and level='write'),
      'view',(part->'view') || jsonb_build_object('action',p_action,'target',p_target,'destination',null,
        'timeZone',(select time_zone from weft.companies where id=company)),
      'revision',weft.review_digest(part->'revision')));
  end if;
  return jsonb_set(plan,'{snapshot,taxRevision}',to_jsonb(weft.review_digest(jsonb_build_array(selection,tax))));
end $$;
revoke all on function weft.review_plan(text,uuid,jsonb,uuid) from public;
