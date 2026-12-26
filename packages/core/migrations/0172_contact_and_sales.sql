-- SPDX-License-Identifier: AGPL-3.0-only
-- A card may stand in for the customer's number only while the person can
-- still open it. The offer reveals neither work nor relatives.
create function weft.contact_card_take(p_contact uuid) returns boolean
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  return exists(select from weft.contact_for(p_contact) f join weft.contacts c on c.id=f.id
    where c.company_id=weft.require_company() and c.erased_at is null
      and weft.contact_receiver_allowed(viewer,c)
      and weft.grant_covers(viewer,'contact','create','{name}',null,array[c.site_id],viewer)
      and weft.grant_covers(viewer,'contact_duplicate','read','{exists,site,assignee}',null,null,null));
end $$;
revoke all on function weft.contact_card_take(uuid) from public;
grant execute on function weft.contact_card_take(uuid) to weft_business;

-- As in 0146, with a second proof for a single contact. Check the card
-- under the team lock before the move itself changes who can read it.
create or replace function weft.contact_take(p_call uuid,p_contact uuid,p_from uuid,p_name text,p_email text,p_phone text,
  p_family text[],p_via uuid)
returns text[] language plpgsql security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  person uuid:=weft.require_web_credential();
  kept text[];
  card boolean:=p_via is null and p_name is null and p_phone is null and p_email is null;
  c weft.contacts;
  boss uuid;
begin
  if card then
    perform weft.lock_team(company);
    if p_family is not null or not weft.contact_card_take(p_contact) then
      raise exception 'cannot take this card' using errcode='42501';
    end if;
  end if;
  kept:=weft.contact_handover_move(p_call,p_contact,p_from,person,'taken',p_family);
  if (not card and p_via is null and weft.contact_take_match(person,p_name,p_email,p_phone) is distinct from p_contact)
    or (p_via is not null and not exists(select from weft.team_effects e join weft.contact_relations r
      on r.company_id=e.company_id and r.type='family'
      and r.first_id=least(e.target_id,p_contact) and r.second_id=greatest(e.target_id,p_contact)
      where e.company_id=company and e.id=p_via and not e.recorded
        and ('with:'||p_contact::text)=any(e.previous)
        and e.action_id='core.contact.taken' and e.actor_name=person::text)) then
    raise exception 'the phone number or email address is not of this contact' using errcode='42501';
  end if;
  if p_via is null and weft.contact_takes_spent(person) then
    raise exception 'too many contacts taken in one day' using errcode='54000';
  end if;
  -- The people responsible are those of the site who can give any contact of it.
  -- With none there, those of the company: somebody always hears of it.
  select * into strict c from weft.contacts where company_id=company and id=p_contact;
  for boss in
    with able as (select u.id,exists(select from weft.user_sites s where s.user_id=u.id and s.site_id=c.site_id) here
      from weft_auth.users u where u.deactivated_at is null and u.id not in(person,p_from)
        and weft.grant_covers(u.id,'contact','update','{assignee}',null,array[c.site_id],null))
    select id from able where here or not exists(select from able where here) order by id
  loop
    perform weft.contact_handover_notice(boss,'contact_taken_team',p_contact,person,0);
  end loop;
  return kept;
end $$;

-- Match document_context (0125) without preparing a PDF or reading any fields.
-- A supplier-only plugin still owns the other controls on the order page.
do $$
declare
  body text:=pg_get_functiondef('weft.plugin_document(text,uuid,jsonb,bytea)'::regprocedure);
  anchor constant text:=$x$'active',config ? 'plugin',$x$;
begin
  if cardinality(string_to_array(body,anchor))<>2 then raise exception 'unexpected document list'; end if;
  execute replace(body,anchor,anchor||$x$
      'orderPreview',weft.quote_sales_on() and exists(select from weft.plugins p
        where p.company_id=tenant and p.state='enabled' and not p.integrity_failed
          and p.plugin_id=config->>'plugin' and p.context_revision::text=config->>'generation'
          and p.manifest->'documents' ? 'orderDocument'),$x$);
end $$;

-- Keep the same lock, rights, version, closed-state guard and audit as 0089.
-- Record who corrected the detail and when, without retaining obsolete addresses.
do $$
declare
  patch record;
  body text;
begin
  for patch in select * from (values
    ('after_sales_change(jsonb)', $x$elsif op='cancel' and$x$,
      $x$elsif op='correct' then
    if jsonb_typeof(p_input->'detail') is distinct from 'string'
      or length(p_input->>'detail')>2000 or p_input->>'detail' !~ '[^[:space:]]'
      or btrim(p_input->>'detail')=btrim(a.detail) then raise exception 'invalid detail'; end if;
    a.detail:=btrim(p_input->>'detail');
    reason:=null;
  elsif op='cancel' and$x$),
    ('after_sales_change(jsonb)', $x$'at',clock_timestamp(),'reason',reason$x$,
      $x$'at',clock_timestamp(),'corrected',op='correct','reason',reason$x$),
    ('after_sales_change(jsonb)', $x$update weft.after_sales set state=a.state$x$,
      $x$update weft.after_sales set detail=a.detail,state=a.state$x$),
    ('after_sales_queue(boolean,integer,text,integer,uuid)', $x$'reason',e->'reason'$x$,
      $x$'corrected',e->'corrected','reason',e->'reason'$x$)
  ) changes(fn,old_text,new_text) loop
    body:=pg_get_functiondef(('weft.'||patch.fn)::regprocedure);
    if cardinality(string_to_array(body,patch.old_text))<>2 then
      raise exception 'unexpected definition of %',patch.fn;
    end if;
    execute replace(body,patch.old_text,patch.new_text);
  end loop;
end $$;
