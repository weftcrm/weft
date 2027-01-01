-- SPDX-License-Identifier: AGPL-3.0-only
-- Only a native reversal validated here has this link. Older inputs were not
-- always closed lists. Never infer a target from them or from ledger order.
alter table weft.payment_events add column reversed_payment uuid;

do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('payment_view(uuid)',$q$'historical',historical,$q$,
      $q$'historical',historical,'linkedReversals',true,$q$),
    ('payment_view(uuid)',$q$'movement',e.input->'movement','reason',e.input->'reason'$q$,
      $q$'movement',case when historical then e.input->>'movement' else e.reversed_payment::text end,
      'reason',case when historical or e.reversed_payment is not null then e.input->'reason' end$q$),
    ('post_payment(uuid,uuid,uuid,jsonb)',$q$  remaining numeric;$q$,
      $q$  remaining numeric;
  chosen uuid;
  room numeric;$q$),
    ('post_payment(uuid,uuid,uuid,jsonb)',$q$weft.payment_entry(data,(snapshot->>'today')::date,'{account}')$q$,
      $q$weft.payment_entry(data,(snapshot->>'today')::date,
        case op when 'reversal' then '{account,movement,reason,seen}'::text[] else '{account}' end)$q$),
    ('post_payment(uuid,uuid,uuid,jsonb)',
      $q$      if amount > (case when op='receipt' then remaining else net end) then raise exception 'payment exceeds balance'; end if;$q$,
      $q$      if op='receipt' then room := remaining;
      else
        -- team_effect has locked the team. The current revision, rights and net
        -- were read under that lock. The deposit can be on an earlier revision,
        -- including a quote that has since become an order.
        if (data->>'reason' in ('mistake','refund','uncleared')) is not true then
          raise exception 'invalid reason'; end if;
        if exists(select from weft.payment_events b where b.company_id=tenant and b.lineage=root
            and b.kind='reversal' and b.reversed_payment is null) then
          raise exception 'unlinked reversal'; end if;
        select e.id,least(net,e.amount-coalesce((select sum(b.amount) from weft.payment_events b
            where b.company_id=tenant and b.lineage=root and b.kind='reversal' and b.reversed_payment=e.id),0))
          into chosen,room
          from weft.payment_events e
          left join weft.order_revisions o on o.company_id=tenant and o.id=e.revision_id
          join weft.quotes q on q.company_id=tenant and q.lineage=root and q.id=coalesce(o.quote_id,e.revision_id)
          where e.company_id=tenant and e.lineage=root and e.kind='receipt' and e.amount is not null
            and e.id::text=data->>'movement'
            and coalesce(o.tax_snapshot,q.tax_snapshot)->>'currency'=snapshot->>'currency';
        if data ? 'seen' and data->'seen' is distinct from jsonb_build_object('net',net::text,'left',room::text)
          then raise exception 'stale payment'; end if;
      end if;
      if (amount<=room) is not true then raise exception 'payment exceeds balance'; end if;$q$),
    ('post_payment(uuid,uuid,uuid,jsonb)',$q$kind,account_id,amount,input)$q$,
      $q$kind,account_id,amount,input,reversed_payment)$q$),
    ('post_payment(uuid,uuid,uuid,jsonb)',$q$op,account,amount,data)$q$,
      $q$op,account,amount,data,chosen)$q$),
    -- The review can also go stale on an imported order. A previous client
    -- supplies no preview and still has the same individual and net limits.
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$'{movement,reason}'::text[]$q$,
      $q$'{movement,reason,seen}'::text[]$q$),
    ('post_historic_payment(uuid,uuid,uuid,jsonb)',$q$        and e.id::text=data->>'movement';$q$,
      $q$        and e.id::text=data->>'movement';
    if data ? 'seen' and data->'seen' is distinct from jsonb_build_object('net',net::text,'left',room::text)
      then raise exception 'stale payment'; end if;$q$)
  ) v(name,needle,replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if array_length(string_to_array(body,f.needle),1)<>2 then
      raise exception 'Unexpected definition of %',f.name; end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
