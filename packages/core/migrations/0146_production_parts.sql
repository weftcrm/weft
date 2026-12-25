-- SPDX-License-Identifier: AGPL-3.0-only
-- A row of a card may say that a part is open for production only. The customer accepts and signs
-- with that part marked "to complete", and the supplier document waits. After the signature a
-- person fills the part on the order, with a note of who confirmed it. The signed document, the
-- quote and the earlier revisions of the order are never written again.

-- The parts of the line that wait, as [{"part","name","text"}]: "text" is what the line prints for
-- the part. Written with the line, so the gate also holds with the plugin off. Null on any other line.
alter table weft.quote_lines add column waiting jsonb;

-- One part filled after the signature: one row, one revision of the order, never changed.
-- `confirmed_by` is the name of a person, typed by the seller. The row follows its order:
--   merge    the quote of an order never moves to another contact, so nothing moves here;
--   export   weft.person_request gives it with the orders of the person (below);
--   erasure  weft.rights_modules answers 'quotes' for a contact with a quote, and that stops the
--            erasure of the whole person (weft.person_blocked, on its way with the migration
--            "person_erasure") before anything goes. The row stays as long as the order does. When
--            an erasure can take an order, it must take these rows in the same step: they have no
--            contact of their own and no other road.
create table weft.order_completions (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  quote_id uuid not null, revision_id uuid not null, line_id uuid not null,
  part jsonb not null, data jsonb not null, body text not null, waiting jsonb,
  confirmed_by text not null check (char_length(confirmed_by) between 1 and 120
    and confirmed_by=btrim(confirmed_by) and confirmed_by !~ '[[:cntrl:]]'),
  confirmed_via text not null check (confirmed_via in ('in_person','phone','email','message')),
  confirmed_on date not null, writer uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  unique (company_id,id), unique (company_id,revision_id),
  foreign key (company_id,quote_id) references weft.quotes(company_id,id),
  -- Written before its revision, which reads it.
  foreign key (company_id,revision_id) references weft.order_revisions(company_id,id) deferrable initially deferred
);
create index order_completions_line on weft.order_completions(company_id,quote_id,line_id);
alter table weft.order_completions enable row level security;
alter table weft.order_completions force row level security;
create policy tenant on weft.order_completions using (company_id=weft.current_company_id())
  with check (company_id=weft.current_company_id());
create trigger orders_fixed before update or delete on weft.order_completions
  for each row execute function weft.order_fixed();
create trigger orders_kept before truncate on weft.order_completions
  for each statement execute function weft.order_fixed();
create trigger rights_lock before insert or update or delete on weft.order_completions
  for each statement execute function weft.rights_write_lock();

-- The lines as they are now: with the parts filled after the signature. A line with an open part
-- that the order no longer has is not made, so it is not here and nothing waits for it.
create function weft.quote_lines_now(p_quote uuid) returns setof weft.quote_lines
language sql stable set search_path='' as $$
  select (jsonb_populate_record(l,coalesce(c.filled,'{}'))).* from weft.quote_lines l
    left join lateral (select jsonb_build_object('data',o.data,'body',o.body,'waiting',o.waiting) filled
      from weft.order_completions o join weft.order_revisions r on r.company_id=o.company_id and r.id=o.revision_id
      where o.company_id=l.company_id and o.quote_id=l.quote_id and o.line_id=l.id
      order by r.revision desc limit 1) c on l.waiting is not null
    where l.company_id=weft.require_company() and l.quote_id=p_quote and (l.waiting is null or coalesce((
      select r.document->'lines' @> jsonb_build_array(jsonb_build_object('id',l.id))
        from weft.order_revisions r where r.company_id=l.company_id and r.quote_id=p_quote
        order by r.revision desc limit 1),true))
$$;
revoke all on function weft.quote_lines_now(uuid) from public;

-- Whether production waits: for the whole quote, or for one line.
create function weft.production_waits(p_quote uuid,p_line uuid default null) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.quote_lines_now(p_quote) l
    where l.waiting is not null and (p_line is null or l.id=p_line))
$$;
revoke all on function weft.production_waits(uuid,uuid) from public;

create function weft.production_ready(p_quote uuid,p_line uuid default null) returns void
language plpgsql stable set search_path='' as $$
begin
  if weft.production_waits(p_quote,p_line) then
    perform weft.line_refuse(jsonb_build_object('problem','production','line',(select min(l.position)
      from weft.quote_lines_now(p_quote) l where l.waiting is not null and (p_line is null or l.id=p_line))));
  end if;
end $$;
revoke all on function weft.production_ready(uuid,uuid) from public;

-- The document of an order whose revision fills a part, or null for any other revision.
create function weft.order_completed(p_document jsonb,p_revision uuid) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_set(p_document,'{lines}',(select jsonb_agg(case when x.l->>'id'=c.line_id::text
      then x.l||jsonb_build_object('body',c.body,'printable',c.body) else x.l end order by x.n)
      from jsonb_array_elements(p_document->'lines') with ordinality x(l,n)))
    from weft.order_completions c where c.company_id=weft.require_company() and c.revision_id=p_revision
$$;
revoke all on function weft.order_completed(jsonb,uuid) from public;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.order.completed',1,'quote','{}',365,'quote','update','{lines}',true);

-- Fills one open part. The caller gives the values of that part and nothing else, so the article,
-- the size, the amounts and the other parts stay as they were signed. The card of today judges
-- the line. `p_seen` is the revision on the page: when two people act at once the second is refused.
create function weft.order_complete(p_call uuid,p_quote uuid,p_seen uuid,p_line uuid,p_part text,p_values jsonb,
  p_by text,p_via text,p_on date) returns text[]
language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.team_effect(p_call,'core.order.completed','quote',p_quote);
  person uuid:=weft.require_web_credential(); q weft.quotes; latest weft.order_revisions; l weft.quote_lines;
  mark jsonb; filled jsonb; verdict jsonb; lang text; old_text text; new_body text; left_open jsonb;
  item uuid:=gen_random_uuid(); saved weft.order_revisions; kept text[];
begin
  -- A signature in progress proves a person for the signature alone.
  perform weft.signing_gate();
  if not weft.order_sales_on() then raise exception 'Sales is off' using errcode='55000'; end if;
  select * into q from weft.quotes where id=p_quote for update;
  if not found or not weft.quote_accept_allowed(p_quote) then
    raise exception 'quote access required' using errcode='42501'; end if;
  select * into latest from weft.order_revisions where company_id=company and quote_id=p_quote
    order by revision desc limit 1;
  if latest.id is null or latest.id is distinct from p_seen then
    perform weft.line_refuse('{"problem":"order_changed"}'); end if;
  select * into l from weft.quote_lines_now(p_quote) x where x.id=p_line;
  select w into mark from jsonb_array_elements(l.waiting) w where w->>'part'=p_part;
  if mark is null or jsonb_typeof(p_values) is distinct from 'object' or p_values ? 'part' then
    raise exception 'no open part' using errcode='22023'; end if;
  if (p_on between weft.tax_company_date(q.accepted_at) and weft.tax_company_date(clock_timestamp())) is not true then
    perform weft.line_refuse(jsonb_build_object('problem','confirmation_date')); end if;
  filled:=jsonb_set(l.data,'{parts}',(select jsonb_agg(case when x.v->>'part'=p_part
    then jsonb_build_object('part',p_part)||p_values else x.v end order by x.n)
    from jsonb_array_elements(l.data->'parts') with ordinality x(v,n)));
  verdict:=weft.line_check(weft.line_rules(l.kind),filled);
  if verdict ? 'problem' then
    perform weft.line_refuse(verdict||jsonb_build_object('line',l.position)); end if;
  if verdict ? 'open' or verdict->'waiting' @> jsonb_build_array(jsonb_build_object('part',p_part)) then
    perform weft.line_refuse(jsonb_build_object('problem','incomplete','line',l.position,'part',mark->'name')); end if;
  -- Only the words of this part change, in the language of the signed text.
  lang:=case when strpos(l.body,mark#>>'{text,it}')>0 then 'it' else 'en' end;
  old_text:=mark#>>array['text',lang];
  new_body:=weft.quote_line_text(overlay(l.body placing verdict#>>array['segments',p_part,lang]
    from strpos(l.body,old_text) for char_length(old_text)));
  if strpos(l.body,old_text)=0 or not weft.quote_text(new_body) then
    raise exception 'the text of the line does not fit' using errcode='22023'; end if;
  select jsonb_agg(w order by n) into left_open from jsonb_array_elements(l.waiting) with ordinality x(w,n)
    where w->>'part'<>p_part;
  insert into weft.order_completions(company_id,quote_id,revision_id,line_id,part,data,body,waiting,
      confirmed_by,confirmed_via,confirmed_on,writer)
    values(company,p_quote,item,p_line,mark||jsonb_build_object('text',verdict#>array['segments',p_part]),
      filled,new_body,left_open,p_by,p_via,p_on,person);
  insert into weft.order_revisions(company_id,id,quote_id,revision,document)
    values(company,item,p_quote,latest.revision+1,'{}') returning * into saved;
  -- The history holds no name: the one who confirmed is only in the row above.
  kept:=array[saved.id::text,saved.number,saved.revision::text,'completed',p_part];
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;
revoke all on function weft.order_complete(uuid,uuid,uuid,uuid,text,jsonb,text,text,date) from public;
grant execute on function weft.order_complete(uuid,uuid,uuid,uuid,text,jsonb,text,text,date) to weft_business;

-- What a person can choose for a part of a line with these fields: the values of an allowed row
-- that no withdrawn row refuses. A field is required when every such row names it.
create function weft.part_fields(rules jsonb,plain jsonb) returns jsonb
language sql stable set search_path='' as $$
  with own as (select f,n,f->>'key' k from jsonb_array_elements(rules#>'{parts,fields}') with ordinality x(f,n)),
    keys as (select array_agg(k) ks from own),
    fit as (select r->'when' w from jsonb_array_elements(rules->'rows') r,keys
      where not r ? 'is' and weft.line_match((r->'when')-ks,plain)),
    offered as (select own.*,(select jsonb_object_agg(v.key,v.value) from jsonb_each(f->'values') v
        where exists(select from fit where w#>array[k,'in'] ? v.key) and not exists(
          select from jsonb_array_elements(rules->'rows') r where r->>'is'='withdrawn'
            and weft.line_match(r->'when',plain||jsonb_build_object(k,v.key)))) vs from own)
  select coalesce(jsonb_agg(jsonb_build_object('key',k,'name',f->'name','required',
      not exists(select from fit where not w ? k))||case when f ? 'values' then jsonb_build_object('values',vs)
      else jsonb_build_object('min',f->'min','max',f->'max') end order by n),'[]')
    from offered where exists(select from fit where w ? k) and (vs is not null or not f ? 'values')
$$;
revoke all on function weft.part_fields(jsonb,jsonb) from public;

-- What a page says about the open parts of a quote or of its order: the ones that wait with the
-- choices of the card, and the ones filled after the signature. Null without a right to read it.
create function weft.order_production(p_quote uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare person uuid:=weft.require_full_person(); latest uuid; waiting jsonb; filled jsonb; editable boolean;
begin
  if not exists(select from weft.quotes q join weft.contacts c on c.id=q.contact_id
    where q.company_id=weft.require_company() and q.id=p_quote and c.merged_into is null
      and weft.grant_covers(person,'quote','read','{title,lines}',q.id,array[c.site_id],c.assignee)) then return null; end if;
  select r.id into latest from weft.order_revisions r where r.quote_id=p_quote order by r.revision desc limit 1;
  editable:=latest is not null and weft.quote_accept_allowed(p_quote) and weft.order_sales_on();
  select jsonb_agg(jsonb_build_object('line',l.id,'position',l.position,'part',w.v->>'part','name',w.v->'name',
      'fields',case when editable then weft.part_fields(r.rules,l.data-'parts') end,'problem',r.rules->>'problem')
      order by l.position,w.n) into waiting
    from weft.quote_lines_now(p_quote) l cross join lateral (select weft.line_rules(l.kind) rules offset 0) r
    cross join lateral jsonb_array_elements(l.waiting) with ordinality w(v,n);
  select jsonb_agg(jsonb_build_object('revision',r.revision,'position',l.position,'name',c.part->'name',
      'text',c.part->'text','by',c.confirmed_by,'via',c.confirmed_via,'on',c.confirmed_on,'at',c.created_at,
      'writer',(select u.name from weft_auth.users u where u.id=c.writer)) order by r.revision) into filled
    from weft.order_completions c join weft.order_revisions r on r.company_id=c.company_id and r.id=c.revision_id
    join weft.quote_lines l on l.company_id=c.company_id and l.id=c.line_id
    where c.company_id=weft.require_company() and c.quote_id=p_quote;
  return jsonb_build_object('order',latest,'canComplete',editable,
    'window',(select jsonb_build_object('from',weft.tax_company_date(q.accepted_at),'to',weft.tax_company_date(statement_timestamp()))
      from weft.quotes q where q.id=p_quote and q.accepted_at is not null),'waiting',coalesce(waiting,'[]'),'filled',coalesce(filled,'[]'));
end $$;
revoke all on function weft.order_production(uuid) from public;
grant execute on function weft.order_production(uuid) to weft_business;

-- One form for a line of a proposal, to compare two of them. The values of the parts in `open` are
-- left out: a part that the customer signed as open for production is equal whatever fills it.
drop function weft.proposal_line(text,jsonb);
create function weft.proposal_line(p_kind text,p_data jsonb,p_open jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select jsonb_build_object('kind',p_kind,'data',case when jsonb_typeof(p_data->'parts')='array'
    then p_data||jsonb_build_object('parts',(select jsonb_agg(y order by y) from jsonb_array_elements(p_data->'parts') x
      cross join lateral (select case when p_open @> jsonb_build_array(jsonb_build_object('part',x->'part'))
        then jsonb_build_object('part',x->'part') else x end y) z))
    else p_data end)
$$;
revoke all on function weft.proposal_line(text,jsonb,jsonb) from public;

-- Whether every saved line has a proposed line of its own that is equal, and none is left. An open
-- part makes one line equal to several, so the pairs are looked for and not only sorted. Both
-- lists have at most eight lines: a set of used ones is a number below 256.
create function weft.proposal_equal(p_saved jsonb,p_asked jsonb) returns boolean
language sql immutable set search_path='' as $$
  with recursive pair as (select s.n s,a.n::integer a from jsonb_array_elements(p_saved) with ordinality s(v,n)
      join jsonb_array_elements(p_asked) with ordinality a(v,n)
        on weft.proposal_line(s.v->>'kind',s.v->'data',s.v->'waiting')
          =weft.proposal_line(a.v->>'kind',a.v->'data',s.v->'waiting')),
    fit(n,used) as (select 0::bigint,0 union
      select f.n+1,f.used|(1<<p.a) from fit f join pair p on p.s=f.n+1 where f.used&(1<<p.a)=0)
  select jsonb_array_length(p_saved)=jsonb_array_length(p_asked)
    and exists(select from fit where n=jsonb_array_length(p_saved))
$$;
revoke all on function weft.proposal_equal(jsonb,jsonb) from public;

do $patch$
declare r record; src text;
begin
  for r in select * from (values
    -- The row state. A withdrawn row wins, then an open one, then one open for production.
    ('line_check(jsonb,jsonb)','gone boolean; is_open boolean;','gone boolean; is_open boolean; later boolean; waiting jsonb; segments jsonb:=''{}'';',1),
    ('line_check(jsonb,jsonb)','bool_or(hit and exact and state=''open''),','bool_or(hit and exact and state=''open''),bool_or(hit and exact and state=''production''),',2),
    ('line_check(jsonb,jsonb)','into gone,is_open,','into gone,is_open,later,',3),
    ('line_check(jsonb,jsonb)','    elsif allowed is not true then','    elsif later and label is not null then
      bits_it:=bits_it||''da completare''::text; bits_en:=bits_en||''to complete''::text;
    elsif allowed is not true then',4),
    ('line_check(jsonb,jsonb)','      it:=it||''; ''||(label->>''it'')||'': ''||array_to_string(bits_it,'' · '');
      en:=en||''; ''||(label->>''en'')||'': ''||array_to_string(bits_en,'' · '');',
      '      segments:=segments||jsonb_build_object(key,jsonb_build_object(''it'',''; ''||(label->>''it'')||'': ''||array_to_string(bits_it,'' · ''),
        ''en'',''; ''||(label->>''en'')||'': ''||array_to_string(bits_en,'' · '')));
      it:=it||(segments#>>array[key,''it'']); en:=en||(segments#>>array[key,''en'']);
      if later and is_open is not true then waiting:=coalesce(waiting,''[]'')||jsonb_build_array(
        jsonb_build_object(''part'',key,''name'',label,''text'',segments->key)); end if;',5),
    ('line_check(jsonb,jsonb)','f jsonb; v jsonb;','key text; f jsonb; v jsonb;',6),
    ('line_check(jsonb,jsonb)','label:=spec->''names''->(unit->>''part'');','key:=unit->>''part''; label:=spec->''names''->key;',7),
    ('line_check(jsonb,jsonb)','else jsonb_build_object(''open'',pending) end;','else jsonb_build_object(''open'',pending) end
    ||case when waiting is null then ''{}'' else jsonb_build_object(''waiting'',waiting) end
    ||case when spec is null then ''{}'' else jsonb_build_object(''segments'',segments) end;',8),
    ('quote_line_class()','  if outside then perform set_config(''weft.company_id'',coalesce(prior,''''),true); end if;
  return new;','  -- The mark of today for the text of today. A copy of a revision is judged with the others.
  new.waiting:=case when new.checked and new.data is not null
    then weft.line_check(weft.line_rules(new.kind),new.data)->''waiting'' end;
  if outside then perform set_config(''weft.company_id'',coalesce(prior,''''),true); end if;
  return new;',9),
    -- A card that opened or closed a part after the save: the text of the line would say the other thing.
    ('quote_lines_problem(uuid,boolean,uuid)','select x.kind,x.data,','select x.waiting,x.kind,x.data,',10),
    ('quote_lines_problem(uuid,boolean,uuid)','      when p_line is not null and l.withdrawn_at','      when l.waiting is distinct from verdict->''waiting'' or exists(select from jsonb_array_elements(l.waiting) w
        where strpos(l.body,w#>>''{text,it}'')=0 and strpos(l.body,w#>>''{text,en}'')=0) then ''altered''
      when p_line is not null and l.withdrawn_at',11),
    ('quote_lines_problem(uuid,boolean,uuid)','verdict-''text''-''item''-''open''','verdict-''text''-''item''-''open''-''waiting''-''segments''',12),
    ('quote_proposal(uuid,uuid,integer,text,jsonb)','''open'',verdict ? ''open'',','''open'',verdict ? ''open'',''waiting'',coalesce(verdict->''waiting'',''[]''),',13),
    ('quote_proposal_key(uuid,uuid,uuid[],jsonb)','select jsonb_agg(x order by x) into saved from (
    select weft.proposal_line(l.kind,l.data) x from','select coalesce(jsonb_agg(x),''[]'') into saved from (
    select jsonb_build_object(''kind'',l.kind,''data'',l.data,''waiting'',l.waiting) x from',14),
    ('quote_proposal_key(uuid,uuid,uuid[],jsonb)','  select jsonb_agg(x order by x) into asked from (
    select weft.proposal_line(p->>''kind'',p->''data'') x from jsonb_array_elements(p_proposed) p) proposed;
','',15),
    ('quote_proposal_key(uuid,uuid,uuid[],jsonb)','case when saved=asked then','case when weft.proposal_equal(saved,p_proposed) then',16),
    ('quote_proposal_key(uuid,uuid,uuid[],jsonb)',' asked jsonb;','',17),
    -- Only the function above writes a completion, so a change by hand never reaches a checked line.
    ('order_store()','new.document := weft.order_amend(prior.document,new.tax_snapshot,new.document,new.quote_id);',
      'new.document := coalesce(weft.order_completed(prior.document,new.id),
        weft.order_amend(prior.document,new.tax_snapshot,new.document,new.quote_id));',18),
    -- The supplier reads the lines as they are now, and only when no part waits.
    ('quote_share_free_texts(uuid)','select body from weft.quote_lines
     where company_id = q.company_id and quote_id = q.id order by position','select body from weft.quote_lines_now(q.id) order by position',19),
    ('quote_share_decide_text(uuid,uuid,bytea,text,text)','from weft.quote_lines l','from weft.quote_lines_now(q.id) l',20),
    ('quote_share_document(weft.quotes,jsonb)','from weft.quote_lines l','from weft.quote_lines_now(q.id) l',21),
    ('quote_share_source(uuid)','select body from weft.quote_lines where company_id = q.company_id and quote_id = q.id','select body from weft.quote_lines_now(q.id)',22),
    ('quote_share_source(uuid)','  perform weft.quote_lines_ready(q.id);','  perform weft.quote_lines_ready(q.id);
  perform weft.production_ready(q.id);',23),
    ('quote_share_live(weft.quote_shares)','  if weft.quote_lines_problem(q.id) is not null then return false; end if;','  if weft.quote_lines_problem(q.id) is not null then return false; end if;
  if weft.production_waits(q.id,p_share.line_id) then return false; end if;',24),
    ('quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)','  perform weft.quote_lines_ready(q.id);','  perform weft.quote_lines_ready(q.id);
  perform weft.production_ready(q.id,line_key);',25),
    ('document_context(uuid,weft.quotes,jsonb)','  else
    if ord.id is null or weft.order_for(q.id,ord.id) is null','    perform weft.production_ready(q.id,(opts->>''line'')::uuid);
  else
    if ord.id is null or weft.order_for(q.id,ord.id) is null',26),
    -- An open page holds a preview only for a line in this list.
    ('plugin_document(text,uuid,jsonb,bytea)','and f.generation::text=config->>''generation''
','and f.generation::text=config->>''generation''
          and not weft.production_waits(q.id,(f.target->>''line'')::uuid)
',27),
    ('person_request(uuid,text)','''quotes'',array(select jsonb_build_object(''number'',q.number','''orderConfirmations'',array(select jsonb_build_object(''order'',o.number,''revision'',o.revision,
      ''line'',c.body,''confirmedBy'',c.confirmed_by,''way'',c.confirmed_via,''date'',c.confirmed_on,''written'',c.created_at)
      from weft.order_completions c join weft.order_revisions o on o.company_id=c.company_id and o.id=c.revision_id
      where c.company_id=tenant and c.quote_id=any(quote_ids) order by o.number,o.revision),
    ''quotes'',array(select jsonb_build_object(''number'',q.number',28)
  ) changes(signature,needle,replacement,step) order by step loop
    src:=pg_get_functiondef(('weft.'||r.signature)::regprocedure);
    if (length(src)-length(replace(src,r.needle,'')))/length(r.needle)<>1 then
      raise exception 'Unexpected text at step % in %',r.step,r.signature; end if;
    execute replace(src,r.needle,r.replacement);
  end loop;
end $patch$;
