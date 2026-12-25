-- SPDX-License-Identifier: AGPL-3.0-only
-- The supplier document of one checked line. It comes from the check of the shop (0166), it is kept
-- beside the production sheets, and the shop can open it, print it or give the link of 0123 to it.
-- An issued document names its check, its line and its supplier in `options` (shopCheck, shopLine,
-- supplier). These keys are not the ones of the older supplier file (`line`) and of the production
-- sheet (`check`), so no path of the one takes the other.

-- The document that a link opens. Null for the links of before, which keep their own rules.
alter table weft.quote_shares add column document_id uuid,
  add foreign key(company_id,document_id) references weft.plugin_documents(company_id,id);
drop index weft.quote_shares_live;
create unique index quote_shares_live on weft.quote_shares(company_id,quote_id,line_id,document_id)
  nulls not distinct where revoked_at is null;
create index plugin_documents_supplier on weft.plugin_documents(company_id,quote_id)
  where issued_at is not null and options ? 'shopLine';

-- Whether something was issued from a check: its production sheet or a supplier document.
create function weft.shop_used(p_check uuid) returns boolean
language sql stable set search_path='' as $$
  select (weft.shop_sheet(p_check)).id is not null or exists(select from weft.plugin_documents d
    where d.company_id=weft.require_company() and d.issued_at is not null and d.options->>'shopCheck'=p_check::text)
$$;
revoke all on function weft.shop_used(uuid) from public;

-- The issued supplier documents of a line for one supplier, the last one first.
create function weft.supplier_issued(q uuid,p_line text,p_supplier text) returns setof weft.plugin_documents
language sql stable set search_path='' as $$
  select d.* from weft.plugin_documents d where d.company_id=weft.require_company() and d.quote_id=q
    and d.issued_at is not null and d.options ? 'shopLine' and d.options->>'shopLine'=p_line
    and d.options->>'supplier'=p_supplier order by d.issued_at desc,d.id
$$;
revoke all on function weft.supplier_issued(uuid,text,text) from public;

-- Whether the document still says what to make: the last one of its line for its supplier, on the
-- order as its check saw it. A new check of the same order changes only the notes for production,
-- which no supplier reads.
create function weft.supplier_current(d weft.plugin_documents) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.quotes q
    join lateral (select r from weft.order_revisions r where r.company_id=q.company_id and r.quote_id=q.id
      order by r.revision desc limit 1) o on true
    join weft.order_shop_checks c on c.company_id=q.company_id and c.quote_id=q.id
    where q.company_id=weft.require_company() and q.id=d.quote_id and q.status='accepted'
      and c.id::text=d.options->>'shopCheck' and c.withdrawn_at is null and c.revision_id=(o.r).id
      and c.seen=sha256(convert_to(weft.order_checked(q,o.r,null)::text,'UTF8')))
    and d.id=(select i.id from weft.supplier_issued(d.quote_id,d.options->>'shopLine',d.options->>'supplier') i limit 1)
$$;
revoke all on function weft.supplier_current(weft.plugin_documents) from public;

-- Whether a link may give the document: it is issued and current, the owner still approves its supplier and
-- the plugin version that wrote it, and nobody asked to erase or limit the data of the customer.
create function weft.supplier_open(d weft.plugin_documents) returns boolean
language sql stable set search_path='' as $$
  select weft.supplier_current(d)
    and (weft.shop_card()).context_revision::text=d.evidence->>'generation'
    and (weft.quote_share_settings_row()).document_settings->'suppliers' ? (d.options->>'supplier')
    and not exists(select from unnest(d.participants) p, unnest(weft.document_contact_family(p)) t where weft.rights_pending(t))
$$;
revoke all on function weft.supplier_open(weft.plugin_documents) from public;

-- What the page of the order says about the supplier documents. weft.shop_view asks for the right.
create function weft.supplier_view(q weft.quotes) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'suppliers',case when (weft.shop_card()).manifest->'documents' ? 'supplierSheet'
      then (weft.quote_share_settings_row()).document_settings->'suppliers' end,
    'documents',(select coalesce(jsonb_agg(jsonb_build_object('id',d.id,'line',d.options->'shopLine',
        'position',d.evidence#>'{shop,position}','supplier',d.options->'supplier','reference',d.options->'reference',
        'version',d.evidence#>'{shop,version}','same',d.evidence#>'{answer,same}','at',weft.shop_time(d.issued_at),
        'current',weft.supplier_current(d),'open',weft.supplier_open(d),'until',(select weft.shop_time(s.expires_at)
          from weft.quote_shares s where s.company_id=d.company_id and s.document_id=d.id and weft.quote_share_live(s)))
        order by d.issued_at desc,d.id),'[]')
      from weft.plugin_documents d where d.company_id=q.company_id and d.quote_id=q.id
        and d.issued_at is not null and d.options ? 'shopLine'))
$$;
revoke all on function weft.supplier_view(weft.quotes) from public;

-- The source of a supplier document. The check stands only with every side complete. The customer,
-- the number of the order, the text of the line and the notes are not here.
create function weft.supplier_context(q weft.quotes,opts jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare ord weft.order_revisions; card weft.plugins:=weft.shop_card(); c weft.order_shop_checks; l jsonb;
  last weft.plugin_documents;
begin
  if (card.manifest->'documents' ? 'supplierSheet') is not true or not weft.shop_allowed(q)
    or ((weft.quote_share_settings_row()).document_settings->'suppliers' ? (opts->>'supplier')) is not true
    then raise no_data_found; end if;
  select * into ord from weft.order_revisions where company_id=q.company_id and quote_id=q.id order by revision desc limit 1;
  c:=weft.shop_check(q,ord);
  if c.id is null or c.id::text is distinct from opts->>'shopCheck' then
    raise exception 'the check changed' using errcode='22023'; end if;
  select x into l from jsonb_array_elements(weft.order_checked(q,ord,card.manifest)) x where x->>'line'=opts->>'shopLine';
  if l is null then raise no_data_found; end if;
  select * into last from weft.supplier_issued(q.id,opts->>'shopLine',opts->>'supplier') limit 1;
  return jsonb_build_object('plugin',card.plugin_id,'version',card.manifest->>'version','generation',card.context_revision,
    'revision',q.revision,'orderId',ord.id,'sheets','[]'::jsonb,'people',array[q.contact_id],'reserved',false,'options',opts,
    'shop',jsonb_build_object('check',c.id,'position',l->'position','quantity',(select x->'quantity'
        from jsonb_array_elements(ord.document->'lines') x where x->>'id'=opts->>'shopLine'),
      'checked',l||jsonb_build_object('names',weft.line_rules(l->>'kind')#>'{parts,names}'),
      'version',coalesce((last.evidence#>>'{shop,version}')::int,0)+1,
      'before',case when last.id is not null then jsonb_build_object('version',last.evidence#>'{shop,version}',
        'quantity',last.evidence#>'{shop,quantity}','names',last.evidence#>'{shop,checked,names}',
        'lang',last.options->'lang','groups',last.evidence#>'{answer,groups}') end));
end $$;
revoke all on function weft.supplier_context(weft.quotes,jsonb) from public;

do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('plugin_document(text,uuid,jsonb,bytea)',$x$ctx:=weft.shop_context(q,opts); else$x$,
      $x$ctx:=weft.shop_context(q,opts); elsif opts ? 'shopLine' then ctx:=weft.supplier_context(q,opts); else$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$'rows',p.manifest#>'{documents,supplierRows}')$x$,
      $x$'rows',p.manifest#>'{documents,supplierRows}','numbers',p.manifest#>'{documents,supplierNumbers}')$x$),
    ('document_readable(uuid,uuid,weft.plugin_documents)',$x$d.options ? 'check'$x$,$x$d.options ?| array['check','shopLine']$x$),
    ('shop_view(weft.quotes)',$x$'checks',coalesce(checks,'[]'))$x$,$x$'checks',coalesce(checks,'[]'),'supplier',weft.supplier_view(q))$x$),
    ('shop_view(weft.quotes)',$x$'withdrawnBy',$x$,$x$'used',weft.shop_used(c.id),'withdrawnBy',$x$),
    -- A check with an issued supplier document stays, as one with its production sheet.
    ('shop_check_write(uuid,weft.quotes,text,jsonb)',$x$sheet:=(weft.shop_sheet(standing.id)).id;$x$,
      $x$if weft.shop_used(standing.id) then sheet:=standing.id; end if;$x$),
    ('shop_check_write(uuid,weft.quotes,text,jsonb)',$x$options->>'check'=standing.id::text$x$,
      $x$standing.id::text in (options->>'check',options->>'shopCheck')$x$),
    ('shop_check_fixed()',$x$old.withdrawn_at is not null and$x$,$x$(old.withdrawn_at is not null or weft.shop_used(old.id)) and$x$),
    -- The link of an issued document gives its bytes as they are.
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)',$x$p_fields ? 'preview', false)$x$,
      $x$p_fields ?| array['preview','document'], false)$x$),
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)',$x$line_key uuid;$x$,$x$line_key uuid; doc uuid;$x$),
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)',$x$  else
  if weft.document_bound(q.id) then raise no_data_found; end if;$x$,$x$  elsif p_fields ? 'document' then
    select * into strict d from weft.plugin_documents where company_id=q.company_id and quote_id=q.id
      and id=(p_fields->>'document')::uuid;
    if weft.supplier_open(d) is not true then raise no_data_found; end if;
    doc:=d.id;
    line_key:=(d.options->>'shopLine')::uuid;
    ctx:=d.evidence;
    p_bytes := d.original;
    settings:=weft.quote_share_settings_row();
    p_fields:=weft.quote_share_default_fields();
    p_source:=d.context_hash;
  else
  if weft.document_bound(q.id) then raise no_data_found; end if;$x$),
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)',$x$line_id is not distinct from line_key$x$,
      $x$line_id is not distinct from line_key and document_id is not distinct from doc$x$),
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)',$x$participants,generation)$x$,$x$participants,generation,document_id)$x$),
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)',$x$(ctx->>'generation')::uuid)$x$,$x$(ctx->>'generation')::uuid,doc)$x$),
    ('quote_share_live(weft.quote_shares)',$x$  if p_share.line_id is not null then$x$,$x$  if p_share.document_id is not null then
    return exists(select from weft.plugin_documents d where d.company_id=p_share.company_id
      and d.id=p_share.document_id and weft.supplier_open(d));
  end if;
  if p_share.line_id is not null then$x$),
    -- After a change of the order the link gives no file. It stays, only to say so until it expires.
    ('document_close()',$x$quote_id=target_id and revoked_at is null returning$x$,
      $x$quote_id=target_id and revoked_at is null and document_id is null returning$x$),
    ('quote_share_preview(uuid,bytea)',$x$    return null;
  end if;$x$,$x$    return (select '{"outdated":true}'::jsonb from weft.quote_shares s
      join weft.private_assets a on a.company_id=s.company_id and a.id=s.asset_id
      join weft.plugin_documents d on d.company_id=s.company_id and d.id=s.document_id
      where s.company_id=weft.require_company() and s.asset_id=p_asset and s.revoked_at is null and a.link_hash=p_hash
        and a.revoked_at is null and a.expires_at>clock_timestamp() and not weft.supplier_current(d));
  end if;$x$),
    ('share_open(uuid,weft.quote_shares)',$x$select s.line_id is null or$x$,
      $x$select s.line_id is null or s.document_id is not null and weft.quote_accept_allowed(s.quote_id) or s.document_id is null and$x$),
    ('person_request(uuid,text)',$x$'shopChecks',array($x$,$x$'supplierDocuments',array(select jsonb_build_object('order',o.number,
      'revision',o.revision,'date',d.issued_at,'line',d.evidence#>'{shop,position}','supplier',d.options->'supplier',
      'reference',d.options->'reference','content',d.evidence->'answer')
      from weft.plugin_documents d join weft.order_revisions o on o.company_id=d.company_id and o.id=(d.options->>'orderId')::uuid
      where d.company_id=tenant and d.quote_id=any(quote_ids) and d.issued_at is not null and d.options ? 'shopLine' order by d.issued_at),
    'shopChecks',array($x$)
  ) v(name,needle,replacement) loop
    body:=pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
