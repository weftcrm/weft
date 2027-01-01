-- SPDX-License-Identifier: AGPL-3.0-only
-- An opaque turn is consumed on each move, even when going back. Neither
-- the upload id nor a pair of identical print ids is a confirmation.
create table weft.quote_sheet_reviews (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  quote_id uuid not null,
  reviewer uuid not null,
  print_id uuid not null,
  source bytea not null,
  turn uuid not null default gen_random_uuid(),
  expires timestamptz not null default clock_timestamp() + interval '1 hour',
  upload uuid,
  scan_hash bytea,
  scan_size bigint,
  scan_type text,
  pages integer check (pages between 1 and 500),
  confirmed integer not null default 0 check (confirmed between 0 and pages),
  previews jsonb not null default '[]',
  sealed xid8,
  accepted_at timestamptz,
  primary key (company_id,quote_id,reviewer),
  unique (company_id,id),
  foreign key (company_id,quote_id) references weft.quotes(company_id,id) on delete cascade
);
alter table weft.quote_sheet_reviews enable row level security;
alter table weft.quote_sheet_reviews force row level security;
create policy quote_sheet_reviews_tenant on weft.quote_sheet_reviews
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());
create trigger no_truncate before truncate on weft.quote_sheet_reviews
  for each statement execute function weft.quote_refuse_truncate();
create unique index quote_review_once on weft.quote_sheet_reviews(company_id,quote_id)
  where accepted_at is not null;

create function weft.quote_review_fixed() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.accepted_at is not null and
    (tg_op <> 'DELETE' or not weft.sale_purge_allows_quote(old.company_id,old.quote_id)) then
    raise exception 'A completed review is fixed' using errcode='22023';
  end if;
  return case when tg_op='DELETE' then old else new end;
end $$;
revoke all on function weft.quote_review_fixed() from public;
create trigger review_fixed before update or delete on weft.quote_sheet_reviews
  for each row execute function weft.quote_review_fixed();

-- A dropped or reaped receipt must not leave the scan fingerprint behind.
-- Success fixes the review before consuming the receipt.
create or replace function weft.quote_sheet_release() returns trigger
language plpgsql set search_path = '' as $$
begin
  delete from weft.quote_sheet_reviews where company_id=old.company_id and quote_id=old.signed_quote
    and reviewer=old.uploader and upload=old.id and accepted_at is null;
  insert into weft.file_byte_drops(company_id,sha256) values(old.company_id,old.sha256)
    on conflict (company_id,sha256) do nothing;
  return old;
end $$;

-- Fingerprint the draft (including ordered lines) and the frozen publication.
-- A later reprint of the same bytes does not replace the publication.
create function weft.quote_review_source(t uuid,q uuid,p uuid) returns bytea
language sql stable set search_path = '' set timezone = 'UTC' as $$
  select sha256(convert_to(jsonb_build_array(1,to_jsonb(d),(
    select jsonb_agg(to_jsonb(l) order by l.position,l.id)
    from weft.quote_lines l where l.company_id=t and l.quote_id=q
  ),to_jsonb(s) - 'reprinted_at')::text,'UTF8'))
  from weft.quotes d join weft.quote_prints s on s.company_id=d.company_id and s.quote_id=d.id
  where d.company_id=t and d.id=q and d.status='draft' and s.id=p and s.published_at is not null
$$;
revoke all on function weft.quote_review_source(uuid,uuid,uuid) from public;

-- Every publication must be identifiable, even a sole print or equal texts.
create or replace function weft.quote_sheet_choices(p_quote uuid)
returns table(id uuid,printed_at timestamptz,language text,sha256 bytea,byte_size bigint,
  template_version integer,time_zone text,terms text,print_extras jsonb,edition jsonb,eligible boolean)
language plpgsql stable security definer set search_path = '' as $$
declare t uuid := weft.require_company();
begin
  perform weft.quote_print_quote(weft.require_full_person(),p_quote);
  return query select p.id,coalesce(p.reprinted_at,p.published_at),p.language,p.sha256,
    p.byte_size,p.template_version,c.time_zone,p.terms,p.print_extras,p.edition,
    weft.quote_print_current(t,p_quote,p.language,p.terms,p.print_extras,p.template_version,p.edition)
    from weft.quote_prints p join weft.companies c on c.id=p.company_id
    where p.company_id=t and p.quote_id=p_quote and p.published_at is not null
    order by coalesce(p.reprinted_at,p.published_at) desc,p.id desc;
exception when sqlstate 'P0002' then return;
end $$;

-- Only the runtime can attest the two independently decoded page counts.
create function weft.quote_review_bind(p_turn uuid,p_upload uuid,p_pages integer,p_scans integer)
returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare next_turn uuid;
begin
  update weft.quote_sheet_reviews r set upload=u.id,scan_hash=u.sha256,scan_size=u.byte_size,
    scan_type=u.media_type,pages=p_pages,turn=gen_random_uuid()
    from weft.file_uploads u
    where r.company_id=weft.require_company() and r.turn=p_turn and r.upload is null
      and r.expires>clock_timestamp() and p_pages=p_scans and p_pages between 1 and 500
      and u.company_id=r.company_id and u.id=p_upload and u.uploader=r.reviewer
      and u.signed_quote=r.quote_id and u.signed_print=r.print_id and u.sheet_ready
      and (u.media_type='application/pdf' or p_pages=1)
    returning r.turn into next_turn;
  if not found then raise exception 'Restart comparison' using errcode='P3944'; end if;
  return next_turn;
end $$;
revoke all on function weft.quote_review_bind(uuid,uuid,integer,integer) from public;
grant execute on function weft.quote_review_bind(uuid,uuid,integer,integer) to weft_runtime;

create function weft.quote_review(p_quote uuid,p_op text,p_turn uuid,p_print uuid,p_pair jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  t uuid := weft.require_company();
  person uuid := weft.require_full_person();
  r weft.quote_sheet_reviews;
  s weft.quote_prints;
  fingerprint bytea;
  repeated integer;
begin
  if p_op='receipt' then
    perform weft.quote_print_quote(person,p_quote);
    return (select jsonb_build_object('print',print_id,'pages',pages,
        'replay',reviewer=person and turn=p_turn and print_id=p_print)
      from weft.quote_sheet_reviews where company_id=t and quote_id=p_quote and accepted_at is not null);
  end if;
  if p_op in ('start','reset','seal') then
    perform weft.quote_edition_lock(t);
    perform from weft.quotes where company_id=t and id=p_quote and status='draft' for update;
    if not found then raise exception 'Draft required' using errcode='22023'; end if;
  end if;
  if weft.quote_can_accept(p_quote) is not true then
    raise exception 'Quote access required' using errcode='42501';
  end if;
  if not weft.quote_writes_open() then raise exception 'Sales off' using errcode='55000'; end if;
  select * into r from weft.quote_sheet_reviews
    where company_id=t and quote_id=p_quote and reviewer=person for update;
  if p_op in ('reset','start') then
    if r.id is not null then
      delete from weft.quote_sheet_reviews where company_id=t and id=r.id;
      delete from weft.file_uploads where company_id=t and id=r.upload and signed_quote=p_quote;
    end if;
    if p_op='reset' then return null; end if;
    fingerprint := weft.quote_review_source(t,p_quote,p_print);
    if fingerprint is null then raise exception 'Choose a print' using errcode='P3944'; end if;
    insert into weft.quote_sheet_reviews(company_id,quote_id,reviewer,print_id,source)
      values(t,p_quote,person,p_print,fingerprint) returning * into r;
  elsif r.turn is distinct from p_turn or r.upload is null or r.expires<=clock_timestamp()
    or r.accepted_at is not null or r.source is distinct from weft.quote_review_source(t,p_quote,r.print_id) then
    raise exception 'Restart comparison' using errcode='P3944';
  end if;
  select * into strict s from weft.quote_prints where company_id=t and quote_id=p_quote and id=r.print_id;
  if weft.quote_print_current(t,p_quote,s.language,s.terms,s.print_extras,s.template_version,s.edition) is not true then
    raise exception 'Reprint required' using errcode='P3946';
  end if;
  -- A scan preview repeated in place of a different printed page cannot
  -- advance. Keep only the hashes and discard them on acceptance.
  if p_op='render' and r.confirmed<r.pages then
    if (jsonb_array_length(p_pair)=2 and (p_pair->>0) ~ '^[0-9a-f]{64}$'
        and (p_pair->>1) ~ '^[0-9a-f]{64}$') is not true then
      raise exception 'Missing page' using errcode='P3944';
    end if;
    select n into repeated from jsonb_array_elements(r.previews) with ordinality as p(pair,n)
      where n<=r.confirmed and pair->>1=p_pair->>1 and pair->>0<>p_pair->>0
      order by n limit 1;
    if repeated is null then
      update weft.quote_sheet_reviews set previews=jsonb_set(previews,array[r.confirmed::text],p_pair)
        where company_id=t and id=r.id;
    end if;
    return jsonb_build_object('repeated',repeated);
  end if;
  if p_op='seal' and r.confirmed=r.pages and r.print_id=p_print then
    perform from weft.file_uploads u where u.company_id=t and u.id=r.upload and u.sheet_ready
      and u.signed_quote=p_quote and u.signed_print=s.id and u.uploader=person
      and (u.sha256,u.byte_size,u.media_type)=(r.scan_hash,r.scan_size,r.scan_type) for update;
    if not found then raise exception 'Missing receipt' using errcode='P3944'; end if;
    update weft.quote_sheet_reviews set sealed=pg_current_xact_id() where company_id=t and id=r.id;
  elsif (p_op='next' and r.confirmed<r.pages and jsonb_array_length(r.previews)>r.confirmed) or (p_op='back' and r.confirmed>0) then
    update weft.quote_sheet_reviews set turn=gen_random_uuid(),
      confirmed=confirmed + case when p_op='next' then 1 else -1 end
      where company_id=t and id=r.id returning * into r;
  elsif p_op is distinct from 'start' then
    raise exception 'Confirm each page' using errcode='P3944';
  end if;
  return jsonb_build_object('turn',r.turn,'upload',r.upload,'company',t,'confirmed',r.confirmed,
    'pages',r.pages,'print',s.id,'original',encode(s.sha256,'hex'),'originalSize',s.byte_size,
    'scan',encode(r.scan_hash,'hex'),'size',r.scan_size,'type',r.scan_type);
end $$;
revoke all on function weft.quote_review(uuid,text,uuid,uuid,jsonb) from public;
grant execute on function weft.quote_review(uuid,text,uuid,uuid,jsonb) to weft_business;

-- Preserve the electronic branch, edition check, frozen texts and consumption
-- of the ready receipt. Even an old caller must seal in this very transaction.
do $patch$
declare
  body text := pg_get_functiondef('weft.quote_fixed()'::regprocedure);
  needle text := '      delete from weft.file_uploads u';
begin
  if strpos(body,needle)=0 then raise exception 'Unexpected acceptance trigger'; end if;
  execute replace(body,needle,$x$      update weft.quote_sheet_reviews r set accepted_at=new.accepted_at,previews='[]'
        where r.company_id=old.company_id and r.quote_id=old.id and r.reviewer=new.accepted_by
          and r.upload=new.signed_upload and r.sealed=pg_current_xact_id()
          and r.accepted_at is null and r.expires>clock_timestamp() and r.confirmed=r.pages
          and r.scan_hash=new.signed_sha256 and r.scan_size=new.signed_size and r.scan_type=new.signed_type
          and r.print_id=(select u.signed_print from weft.file_uploads u
            where u.company_id=old.company_id and u.id=new.signed_upload)
          and r.source=weft.quote_review_source(old.company_id,old.id,r.print_id);
      if not found then raise exception 'A completed comparison is required' using errcode='22023'; end if;
      delete from weft.quote_sheet_reviews where company_id=old.company_id and quote_id=old.id
        and accepted_at is null;
$x$ || needle);
end $patch$;
