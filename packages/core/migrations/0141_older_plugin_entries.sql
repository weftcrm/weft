-- SPDX-License-Identifier: AGPL-3.0-only
-- Closes what the older entries of a plugin with code still left open, before a published
-- installation opens them: records and consents of another contact, a session that ends before a
-- commit, and the digest of a value that outlives the contact.

-- A live link to this contact, also through a merge. The other people of the record do not count.
create function weft.record_of_contact(item uuid,contact uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.record_subjects s where s.company_id=weft.current_company_id()
    and s.kind='plugin' and s.record_id=item and s.ended_at is null
    and weft.conversation_contact(s.subject_id)=contact)
$$;
revoke all on function weft.record_of_contact(uuid,uuid) from public;

-- The receipt of a keyed write says that it happened, never what it wrote. Its digest has a salt of
-- its own. The digests from before are hashed again with one, so a repeat still finds them. Their
-- contact is not known.
alter table weft.plugin_write_receipts
  add column contact uuid,
  add column salt uuid not null default gen_random_uuid(),
  add foreign key (company_id,contact) references weft.contacts(company_id,id) on delete cascade;
create index plugin_write_receipts_contact on weft.plugin_write_receipts(company_id,contact);

create function weft.plugin_write_digest(salt uuid,input bytea) returns bytea
language sql immutable set search_path='' as $$ select sha256(uuid_send(salt)||input) $$;
revoke all on function weft.plugin_write_digest(uuid,bytea) from public;

alter table weft.plugin_write_receipts no force row level security;
update weft.plugin_write_receipts set input_hash=weft.plugin_write_digest(salt,input_hash);
alter table weft.plugin_write_receipts force row level security;

create function weft.plugin_write_receipt(company uuid,installation uuid,key uuid,contact uuid,input bytea)
returns void language sql set search_path='' as $$
  insert into weft.plugin_write_receipts(company_id,installation,idempotency_key,contact,salt,input_hash)
    select $1,$2,$3,$4,s,weft.plugin_write_digest(s,$5) from (select gen_random_uuid() s offset 0) new
$$;
revoke all on function weft.plugin_write_receipt(uuid,uuid,uuid,uuid,bytea) from public;

-- An erased contact keeps its row, so the cascade does not see the erasure. A receipt without a
-- contact may be of this one. Without it a repeat finds the record itself, and writes nothing.
create function weft.forget_write_receipts() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  delete from weft.plugin_write_receipts where company_id=new.company_id
    and (contact is null or contact=new.id or weft.conversation_contact(contact)=new.id);
  return null;
end $$;
revoke all on function weft.forget_write_receipts() from public;
create trigger forget_write_receipts after update of erased_at on weft.contacts
  for each row when (new.erased_at is not null) execute function weft.forget_write_receipts();

-- Each change must find exactly the text that it replaces, or the migration stops.
do $patch$
declare
  r record;
  src text;
  -- The team first, as everywhere, then the session: it cannot end before this commit any more.
  team constant text:='perform weft.lock_team(';
  held constant text:=' perform weft.lock_open_web_session();';
  saved constant text:='insert into weft.plugin_write_receipts (company_id, installation, idempotency_key, input_hash)';
  contact_write constant text:='contact_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid)';
  event_write constant text:='plugin_event_create_record(uuid,bytea,text,uuid,text,text,text,jsonb)';
  company_write constant text:='company_record_before_access(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)';
begin
  for r in select *,lead(signature) over(order by signature,step) is distinct from signature as complete
  from (values
    (1,contact_write,team||'company);',team||'company);'||held,1),
    (2,'plugin_record_undo(bytea,text,uuid,text,text,uuid)',team||'company);',team||'company);'||held,1),
    (3,'company_record_before_purpose(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)',
      team||'weft.require_company());',team||'weft.require_company());'||held,1),
    (4,'plugin_number(bytea,text,uuid,text,text,text,uuid,boolean)',team||'tenant);',team||'tenant);'||held,1),
    (5,'plugin_anchor(bytea,text,uuid,text,uuid,text,text)',team||'tenant);',team||'tenant);'||held,1),
    (6,'plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)',team||'tenant);',team||'tenant);'||held,1),
    (7,company_write,'(standalone or weft.company_link(viewer,d.id,false) is not null)',
      '(standalone or (weft.company_link(viewer,d.id,false) is not null and weft.record_of_contact(d.id,ctx.target)))',1),
    (8,company_write,'if linked is null or (','if linked is null or not weft.record_of_contact(item.id,ctx.target) or (',1),
    (9,'consent_live(bytea,text,uuid,uuid,text)','if ctx.id is null or',
      'if ctx.id is null or p_subject is distinct from p_target or',1),
    (10,contact_write,'select r.input_hash into','select case when r.input_hash=weft.plugin_write_digest(r.salt,hash) then hash end into',1),
    (11,contact_write,saved,'perform weft.plugin_write_receipt',2),
    (12,contact_write,'values (company, card.id, p_idempotency_key, hash)','(company,card.id,p_idempotency_key,p_target,hash)',2),
    (13,event_write,'select receipt.input_hash into',
      'select case when receipt.input_hash=weft.plugin_write_digest(receipt.salt,hash) then hash end into',1),
    (14,event_write,saved,'perform weft.plugin_write_receipt',1),
    (15,event_write,'values (company, ctx.installation, p_key, hash)','(company,ctx.installation,p_key,
      (select f.target_id from weft.audit_facts f where f.company_id=company and f.id=ctx.fact and f.target_kind=''contact''),hash)',1),
    (16,company_write,'if (item.resource=evidence->>''state'' and','if (subject=ctx.target and item.resource=evidence->>''state'' and',1)
  ) changes(step,signature,needle,replacement,times) order by signature,step loop
    src:=coalesce(src,pg_get_functiondef(('weft.'||r.signature)::regprocedure));
    if (length(src)-length(replace(src,r.needle,'')))/length(r.needle)<>r.times then
      raise exception 'Unexpected text in %',r.signature;
    end if;
    src:=replace(src,r.needle,r.replacement);
    if r.complete then execute src; src:=null; end if;
  end loop;
end $patch$;
