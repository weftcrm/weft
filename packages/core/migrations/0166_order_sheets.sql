-- SPDX-License-Identifier: AGPL-3.0-only
-- The documents of an order read its checked lines (0130), with the parts filled after the
-- signature (0153). A line of the new screens makes no plugin sheet, so its document was empty.
-- The shop says that it checked an order, and then it can issue a production sheet for the staff.

-- One check of the shop, on one revision of an order. `seen` is the digest of the checked lines of
-- that moment: a check stands only for them. `notes` are free words for production, so a name can be
-- there by mistake. No plugin and no supplier document reads them. The row follows its order:
--   export   weft.person_request gives it with the orders of the person (below);
--   erasure  as for weft.order_completions (0153): the quote of the order stops the erasure of the
--            whole person before anything goes. When an erasure can take an order, it must take
--            these rows and the issued sheets in the same step.
create table weft.order_shop_checks (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  quote_id uuid not null, revision_id uuid not null, seen bytea not null,
  checker uuid not null, checked_at timestamptz not null default clock_timestamp(),
  notes jsonb not null check (jsonb_typeof(notes)='array' and octet_length(notes::text)<=65536),
  withdrawn_by uuid, withdrawn_at timestamptz, check ((withdrawn_by is null)=(withdrawn_at is null)),
  unique(company_id,id), foreign key(company_id,quote_id) references weft.quotes(company_id,id),
  foreign key(company_id,revision_id) references weft.order_revisions(company_id,id)
);
create index order_shop_checks_quote on weft.order_shop_checks(company_id,quote_id,checked_at);
alter table weft.order_shop_checks enable row level security;
alter table weft.order_shop_checks force row level security;
create policy tenant on weft.order_shop_checks using (company_id=weft.current_company_id())
  with check (company_id=weft.current_company_id());
create trigger rights_lock before insert or update or delete on weft.order_shop_checks
  for each statement execute function weft.rights_write_lock();
create trigger orders_kept before truncate on weft.order_shop_checks
  for each statement execute function weft.order_fixed();
-- One check gives one sheet, whoever issues it first.
create unique index plugin_documents_shop on weft.plugin_documents(company_id,(options->>'check'))
  where issued_at is not null and options ? 'check';

-- The issued sheet of a check.
create function weft.shop_sheet(p_check uuid) returns weft.plugin_documents
language sql stable set search_path='' as $$
  select d.* from weft.plugin_documents d where d.company_id=weft.require_company()
    and d.issued_at is not null and d.options ? 'check' and d.options->>'check'=p_check::text
$$;
revoke all on function weft.shop_sheet(uuid) from public;

-- A check is withdrawn once, and never after its sheet. Its notes can only be emptied.
create function weft.shop_check_fixed() returns trigger language plpgsql set search_path='' as $$
begin
  if tg_op='DELETE' or (weft.shop_sheet(old.id)).id is not null or old.withdrawn_at is not null and
      (new.withdrawn_by,new.withdrawn_at) is distinct from (old.withdrawn_by,old.withdrawn_at)
    or new.notes is distinct from old.notes and new.notes<>'[]'
    or to_jsonb(new)-'{notes,withdrawn_by,withdrawn_at}'::text[]<>to_jsonb(old)-'{notes,withdrawn_by,withdrawn_at}'::text[]
  then raise exception 'a check of the shop does not change' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function weft.shop_check_fixed() from public;
create trigger shop_check_fixed before update or delete on weft.order_shop_checks
  for each row execute function weft.shop_check_fixed();

-- The checked data of the lines that the order has now, in its order. With a card, only the lines
-- of the kinds that this card declares.
create function weft.order_checked(q weft.quotes,ord weft.order_revisions,card jsonb) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('line',l.id,'position',x.n,'kind',l.kind,'values',l.data-'parts','parts',
      (select coalesce(jsonb_agg(jsonb_build_object('part',p.v->'part','values',p.v-'part') order by p.n),'[]')
        from jsonb_array_elements(l.data->'parts') with ordinality p(v,n))) order by x.n),'[]')
    from jsonb_array_elements(ord.document->'lines') with ordinality x(line,n)
    join weft.quote_lines_now(q.id) l on l.id::text=x.line->>'id'
    where l.checked and l.data is not null and (card is null or exists(
      select from jsonb_array_elements(card#>'{data,adds,lineKinds}') k where k->>'key'=l.kind))
$$;
revoke all on function weft.order_checked(weft.quotes,weft.order_revisions,jsonb) from public;

-- The check that stands now: on the latest revision, for the same checked lines, not withdrawn.
create function weft.shop_check(q weft.quotes,ord weft.order_revisions) returns weft.order_shop_checks
language sql stable set search_path='' as $$
  select c.* from weft.order_shop_checks c where c.company_id=q.company_id and c.quote_id=q.id
    and c.withdrawn_at is null and c.revision_id=ord.id
    and c.seen=sha256(convert_to(weft.order_checked(q,ord,null)::text,'UTF8'))
    order by c.checked_at desc,c.id limit 1
$$;
revoke all on function weft.shop_check(weft.quotes,weft.order_revisions) from public;

-- The plugin that the owner chose for the documents, when it declares a production sheet.
create function weft.shop_card() returns weft.plugins language sql stable set search_path='' as $$
  select p.* from weft.plugins p, lateral (select (weft.quote_share_settings_row()).document_settings) s(config)
    where p.company_id=weft.require_company() and p.state='enabled' and not p.integrity_failed
      and p.context_revision::text=s.config->>'generation' and p.plugin_id=s.config->>'plugin'
      and p.manifest->'documents' ? 'productionDocument'
$$;
revoke all on function weft.shop_card() from public;

-- Whether this person may check the order and make its sheet now. The rights on the order are enough:
-- the sheet never has the customer, so the shop needs no access to that person.
create function weft.shop_allowed(q weft.quotes) returns boolean
language sql stable set search_path='' as $$
  select q.status='accepted' and weft.quote_sales_on() and weft.completion_allowed(q.id) is true
    and not exists(select from unnest(weft.document_contact_family(q.contact_id)) t where weft.rights_pending(t))
$$;
revoke all on function weft.shop_allowed(weft.quotes) from public;

-- A moment in the time of the company, so that every page and every paper says the same.
create function weft.shop_time(p_at timestamptz) returns text language sql stable set search_path='' as $$
  select to_char(p_at at time zone t.time_zone,'YYYY-MM-DD HH24:MI') from weft.companies t where t.id=weft.require_company()
$$;
revoke all on function weft.shop_time(timestamptz) from public;

-- What the page of the order says to a person who may update it. Null for anybody else, and for an
-- order without lines of that plugin and without checks.
create function weft.shop_view(q weft.quotes) returns jsonb
language plpgsql stable set search_path='' as $$
declare ord weft.order_revisions; card weft.plugins:=weft.shop_card(); standing uuid; parts jsonb; checks jsonb;
begin
  if weft.quote_accept_allowed(q.id) is not true then return null; end if;
  select * into ord from weft.order_revisions where company_id=q.company_id and quote_id=q.id order by revision desc limit 1;
  standing:=(weft.shop_check(q,ord)).id;
  if card.id is not null then
    select jsonb_agg(jsonb_build_object('line',l->'line','position',l->'position','part',p.v->'part',
        'name',weft.line_rules(l->>'kind')#>array['parts','names',p.v->>'part']) order by x.n,p.n) into parts
      from jsonb_array_elements(weft.order_checked(q,ord,card.manifest)) with ordinality x(l,n)
      left join lateral jsonb_array_elements(l->'parts') with ordinality p(v,n) on true;
  end if;
  select jsonb_agg(jsonb_build_object('id',c.id,'revision',r.revision,'current',c.id is not distinct from standing,
      'by',(select u.name from weft_auth.users u where u.id=c.checker),'at',weft.shop_time(c.checked_at),'notes',c.notes,
      'withdrawnBy',(select u.name from weft_auth.users u where u.id=c.withdrawn_by),'withdrawnAt',weft.shop_time(c.withdrawn_at),
      'sheet',case when d.id is not null then jsonb_build_object('id',d.id,'at',weft.shop_time(d.issued_at),
        'version',d.evidence#>'{shop,version}') end) order by c.checked_at desc,c.id) into checks
    from weft.order_shop_checks c join weft.order_revisions r on r.company_id=c.company_id and r.id=c.revision_id
    left join lateral weft.shop_sheet(c.id) d on true
    where c.company_id=q.company_id and c.quote_id=q.id;
  if parts is null and checks is null then return null; end if;
  return jsonb_build_object('order',ord.id,'open',parts is not null and weft.shop_allowed(q),
    'ended',q.status<>'accepted' or jsonb_array_length(ord.document->'lines')=0,
    'waits',weft.production_waits(q.id),'parts',coalesce(parts,'[]'),'checks',coalesce(checks,'[]'));
end $$;
revoke all on function weft.shop_view(weft.quotes) from public;

-- Writes a check, or withdraws the one that stands. The caller holds the lock of the team.
create function weft.shop_check_write(viewer uuid,q weft.quotes,p_mode text,p_options jsonb) returns jsonb
language plpgsql volatile set search_path='' as $$
declare ord weft.order_revisions; card weft.plugins:=weft.shop_card(); standing weft.order_shop_checks; mine jsonb;
  notes jsonb:=p_options->'notes'; sheet uuid;
begin
  if not weft.shop_allowed(q) then raise no_data_found; end if;
  select * into ord from weft.order_revisions where company_id=q.company_id and quote_id=q.id order by revision desc limit 1;
  standing:=weft.shop_check(q,ord);
  sheet:=(weft.shop_sheet(standing.id)).id;
  if p_mode='uncheck' then
    if standing.id is null or sheet is not null or standing.id::text is distinct from p_options->>'id' then
      raise exception 'the check changed' using errcode='22023'; end if;
    delete from weft.plugin_documents where company_id=q.company_id and issued_at is null and options->>'check'=standing.id::text;
    update weft.order_shop_checks set withdrawn_by=viewer,withdrawn_at=clock_timestamp()
      where company_id=q.company_id and id=standing.id;
    return '{}';
  end if;
  -- The page saw another order, or somebody else has checked it in the meantime.
  if p_options->>'revision' is distinct from ord.id::text or (standing.id is not null and sheet is null)
    or p_options->>'after' is distinct from standing.id::text then
    raise exception 'the check changed' using errcode='22023'; end if;
  if card.id is null then raise no_data_found; end if;
  mine:=weft.order_checked(q,ord,card.manifest);
  if mine='[]' then raise no_data_found; end if;
  perform weft.production_ready(q.id);
  if jsonb_typeof(notes) is distinct from 'array' then raise exception 'invalid note' using errcode='22023'; end if;
  if (select count(*)<>count(distinct (n->>'line',n->>'part')) from jsonb_array_elements(notes) n)
    or exists(select from jsonb_array_elements(notes) n where jsonb_typeof(n) is distinct from 'object'
      or n-'{line,part,text}'::text[]<>'{}' or jsonb_typeof(n->'text') is distinct from 'string'
      or weft.quote_text(n->>'text') is not true or not exists(
        select from jsonb_array_elements(mine) l left join lateral jsonb_array_elements(l->'parts') p on true
          where l->>'line'=n->>'line' and p->>'part' is not distinct from n->>'part'))
    then raise exception 'invalid note' using errcode='22023'; end if;
  -- A name written by mistake in a check without a sheet goes away with the new check.
  update weft.order_shop_checks c set notes='[]' where c.company_id=q.company_id and c.quote_id=q.id
    and c.notes<>'[]' and (weft.shop_sheet(c.id)).id is null;
  insert into weft.order_shop_checks(company_id,quote_id,revision_id,seen,checker,notes)
    values(q.company_id,q.id,ord.id,sha256(convert_to(weft.order_checked(q,ord,null)::text,'UTF8')),viewer,notes);
  return '{}';
end $$;
revoke all on function weft.shop_check_write(uuid,weft.quotes,text,jsonb) from public;

-- The source of a production sheet. The number of the order is here, the customer is not.
create function weft.shop_context(q weft.quotes,opts jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare ord weft.order_revisions; card weft.plugins:=weft.shop_card(); c weft.order_shop_checks; mine jsonb;
begin
  if card.id is null or not weft.shop_allowed(q) then raise no_data_found; end if;
  select * into ord from weft.order_revisions where company_id=q.company_id and quote_id=q.id order by revision desc limit 1;
  c:=weft.shop_check(q,ord);
  if c.id is null or c.id::text is distinct from opts->>'check' or (weft.shop_sheet(c.id)).id is not null then
    raise exception 'the check changed' using errcode='22023'; end if;
  -- The owner may have chosen another plugin after the check, without the kinds of this order.
  mine:=weft.order_checked(q,ord,card.manifest);
  if mine='[]' then raise no_data_found; end if;
  perform weft.production_ready(q.id);
  return jsonb_build_object('plugin',card.plugin_id,'version',card.manifest->>'version','generation',card.context_revision,
    'revision',q.revision,'orderId',ord.id,'sheets','[]'::jsonb,'people',array[q.contact_id],'reserved',false,'options',opts,
    'shop',jsonb_build_object('check',c.id,'number',ord.number,'revision',ord.revision,
      'version',(select count(*)+1 from weft.plugin_documents d where d.company_id=q.company_id and d.quote_id=q.id
        and d.issued_at is not null and d.options ? 'check'),
      'by',(select u.name from weft_auth.users u where u.id=c.checker),
      'at',weft.shop_time(c.checked_at),
      'notes',c.notes,'checked',(select jsonb_agg(l||jsonb_build_object('names',weft.line_rules(l->>'kind')#>'{parts,names}') order by n)
        from jsonb_array_elements(mine) with ordinality x(l,n)),
      'lines',(select jsonb_agg(jsonb_build_object('line',l->'id','quantity',l->'quantity','text',l->'body') order by n)
        from jsonb_array_elements(ord.document->'lines') with ordinality x(l,n))));
end $$;
revoke all on function weft.shop_context(weft.quotes,jsonb) from public;

alter table weft.plugin_document_events drop constraint plugin_document_events_decision_check;
alter table weft.plugin_document_events add constraint plugin_document_events_decision_check
  check (decision in ('configure','verify','preview','issue','original','check','uncheck'));

do $patch$
declare f record; body text;
begin
  for f in select * from (values
    -- The document of the customer. Without checked lines the source is the one of before, key by key.
    ('document_context(uuid,weft.quotes,jsonb)',$x$proof jsonb; labels jsonb;$x$,$x$proof jsonb; labels jsonb; checked jsonb:='[]';$x$),
    ('document_context(uuid,weft.quotes,jsonb)',$x$'settings',config->'company');$x$,$x$'settings',config->'company');
    checked:=weft.order_checked(q,ord,card.manifest);
    if checked<>'[]' then result:=result||jsonb_build_object('checked',checked); end if;$x$),
    ('document_context(uuid,weft.quotes,jsonb)',$x$where row#>>'{binding,lineId}'=l->>'id'))$x$,
      $x$where row#>>'{binding,lineId}'=l->>'id') and not checked @> jsonb_build_array(jsonb_build_object('line',l->'id')))$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$('configure','verify','preview','issue','original')$x$,
      $x$('configure','verify','preview','issue','original','check','uncheck')$x$),
    -- Who may update the order fills the identifiers too, not only the owner.
    ('plugin_document(text,uuid,jsonb,bytea)',$x$p_mode in ('list','verify') and weft.record_web_owner(viewer) and$x$,
      $x$p_mode in ('list','verify') and (weft.record_web_owner(viewer) or weft.completion_allowed(q.id) is true) and$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$  if p_mode='verify' then raise no_data_found; end if;$x$,
      $x$  if p_mode='verify' then raise no_data_found; end if;
  if p_mode in ('check','uncheck') then return weft.shop_check_write(viewer,q,p_mode,p_options); end if;$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$jsonb_build_object('fiscal',fiscal,$x$,
      $x$jsonb_build_object('production',weft.shop_view(q),'fiscal',fiscal,$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$opts:=p_options-'digest';$x$,$x$opts:=p_options-'digest'-'answer';$x$),
    ('plugin_document(text,uuid,jsonb,bytea)',$x$ctx:=weft.document_context(viewer,q,opts);$x$,
      $x$if opts ? 'check' then ctx:=weft.shop_context(q,opts); else ctx:=weft.document_context(viewer,q,opts); end if;$x$),
    -- The checked data of Weft and the answer of the plugin stay beside the sheet: a wrong version
    -- of a plugin can be found later.
    ('plugin_document(text,uuid,jsonb,bytea)',$x$from jsonb_array_elements(ctx->'sheets') x)),$x$,
      $x$from jsonb_array_elements(ctx->'sheets') x))||case when ctx ? 'shop'
          then jsonb_build_object('shop',ctx->'shop','answer',p_options->'answer') else '{}' end,$x$),
    -- A production sheet is for who may update the order, also when it is old.
    ('document_readable(uuid,uuid,weft.plugin_documents)',$x$where weft.flow_person_ok(viewer,anchor,x) is not true$x$,
      $x$where (case when d.options ? 'check' then weft.quote_accept_allowed(d.quote_id) else weft.flow_person_ok(viewer,anchor,x) end) is not true$x$),
    ('person_request(uuid,text)',$x$'orderConfirmations',array($x$,
      $x$'shopChecks',array(select jsonb_build_object('order',o.number,'revision',o.revision,'date',c.checked_at,
      'notes',c.notes,'withdrawn',c.withdrawn_at,'sheetIssued',(weft.shop_sheet(c.id)).issued_at)
      from weft.order_shop_checks c join weft.order_revisions o on o.company_id=c.company_id and o.id=c.revision_id
      where c.company_id=tenant and c.quote_id=any(quote_ids) order by c.checked_at),
    'orderConfirmations',array($x$)
  ) v(name,needle,replacement) loop
    body:=pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
