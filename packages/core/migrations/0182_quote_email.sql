-- SPDX-License-Identifier: AGPL-3.0-only
-- Send a published quote by email (G3c): opens a conversation on the shop
-- mailbox with the stored PDF attached (or its protected link when too large),
-- respecting contact refusals and keeping all other mailbox conversations
-- hidden from non-operator sellers.

alter table weft.conversation_threads
  add column quote_mail boolean not null default false;

-- Only weft.quote_email_begin() may mark a thread as opened by a quote email.
-- Runtime roles (weft_business, weft_runtime, weft_assistant) have no INSERT
-- or UPDATE privilege on weft.conversation_threads and cannot forge the mark;
-- PG_CONTEXT (locale-independent) guards privileged callers against accidental
-- writes outside weft.quote_email_begin().
create function weft.quote_mail_thread_guard() returns trigger
language plpgsql set search_path = '' as $$
declare
  stack text;
begin
  if tg_op = 'INSERT' then
    if new.quote_mail then
      get diagnostics stack = pg_context;
      if stack not like '%weft.quote_email_begin(%' then
        raise exception 'quote mail thread denied' using errcode = '42501';
      end if;
    end if;
  elsif tg_op = 'UPDATE' then
    if new.quote_mail is distinct from old.quote_mail then
      raise exception 'quote mail thread fixed' using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
revoke all on function weft.quote_mail_thread_guard() from public;
create trigger quote_mail_thread_guard
  before insert or update on weft.conversation_threads
  for each row execute function weft.quote_mail_thread_guard();

-- Protected links for stored quote prints that exceed the email attachment cap.
-- (Published quote_prints rows are immutable via quote_prints_fixed; omitting a
-- table-level FK to quote_prints keeps truncate weft.quote_prints hitting its
-- 42501 trigger rather than 0A000.)
-- Email links (print_id is not null) stay independent of each other and of the
-- ordinary supplier-link panel; all of them still close with the quote.
alter table weft.quote_shares
  add column print_id uuid;

drop index weft.quote_shares_live;
create unique index quote_shares_live
  on weft.quote_shares (company_id, quote_id, line_id, document_id)
  nulls not distinct
  where revoked_at is null and print_id is null;

-- One row per quote email attempt. Holds no personal data of its own: recipient
-- and subject live on conversation_threads and body/attachment on
-- conversation_messages, so person export and erasure cover them as usual.
-- share_id uses ON DELETE SET NULL (share_id) so erasure can remove quote_shares
-- and private_assets without being blocked by the send row.
create table weft.quote_email_sends (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  quote_id uuid not null,
  print_id uuid not null,
  print_sha256 bytea not null check (pg_catalog.octet_length(print_sha256) = 32),
  revision integer not null check (revision >= 1),
  channel_id uuid not null,
  thread_id uuid not null,
  message_id uuid not null,
  sender_id uuid not null references weft_auth.users (id),
  delivery_mode text not null check (delivery_mode in ('attachment', 'link')),
  share_id uuid,
  client_key text not null check (char_length(client_key) between 1 and 120),
  failure_reason text,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  unique (company_id, id),
  unique (company_id, quote_id, client_key),
  foreign key (company_id, quote_id) references weft.quotes (company_id, id),
  foreign key (company_id, channel_id) references weft.conversation_channels (company_id, id),
  foreign key (company_id, thread_id) references weft.conversation_threads (company_id, id),
  foreign key (company_id, message_id) references weft.conversation_messages (company_id, id),
  foreign key (company_id, share_id) references weft.quote_shares (company_id, id) on delete set null (share_id)
);
create index quote_email_sends_quote_idx
  on weft.quote_email_sends (company_id, quote_id, created_at desc, id desc);
create index quote_email_sends_thread_idx
  on weft.quote_email_sends (company_id, thread_id, created_at desc, id desc);
alter table weft.quote_email_sends enable row level security;
alter table weft.quote_email_sends force row level security;
create policy quote_email_sends_tenant on weft.quote_email_sends
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Cancelling or replacing (superseding) a quote closes any queued quote emails
-- with the reason so they never stay stuck as "not sent yet" and can never leave.
create function weft.quote_email_close_stale() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status in ('superseded', 'cancelled') and old.status is distinct from new.status then
    update weft.quote_email_sends s
       set failure_reason = new.status
      from weft.conversation_messages m
     where s.company_id = new.company_id
       and m.company_id = new.company_id
       and s.quote_id = new.id
       and m.id = s.message_id
       and m.delivery_status = 'queued';
    update weft.conversation_messages m
       set delivery_status = 'failed'
      from weft.quote_email_sends s
     where m.company_id = new.company_id
       and s.company_id = new.company_id
       and s.quote_id = new.id
       and m.id = s.message_id
       and m.delivery_status = 'queued';
  end if;
  return new;
end $$;
revoke all on function weft.quote_email_close_stale() from public;
create trigger quote_email_close_stale
  after update of status on weft.quotes
  for each row execute function weft.quote_email_close_stale();

create function weft.quote_email_close_order_cancel() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update weft.quote_email_sends s
     set failure_reason = 'cancelled'
    from weft.conversation_messages m
   where s.company_id = new.company_id
     and m.company_id = new.company_id
     and s.quote_id = new.quote_id
     and m.id = s.message_id
     and m.delivery_status = 'queued';
  update weft.conversation_messages m
     set delivery_status = 'failed'
    from weft.quote_email_sends s
   where m.company_id = new.company_id
     and s.company_id = new.company_id
     and s.quote_id = new.quote_id
     and m.id = s.message_id
     and m.delivery_status = 'queued';
  return new;
end $$;
revoke all on function weft.quote_email_close_order_cancel() from public;
create trigger quote_email_close_order_cancel
  after insert on weft.order_cancellations
  for each row execute function weft.quote_email_close_order_cancel();

-- Mirror web_failure (e.g. 'handed_over' from 0144_contact_handover) into
-- quote_email_sends.failure_reason whenever an external transition closes a
-- queued quote email to failed.
create function weft.quote_email_sync_web_failure() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.delivery_status = 'failed'
     and old.delivery_status = 'queued'
     and new.web_failure is not null then
    update weft.quote_email_sends
       set failure_reason = coalesce(failure_reason, new.web_failure)
     where company_id = new.company_id
       and message_id = new.id;
  end if;
  return new;
end $$;
revoke all on function weft.quote_email_sync_web_failure() from public;
create trigger quote_email_sync_web_failure
  after update of delivery_status on weft.conversation_messages
  for each row execute function weft.quote_email_sync_web_failure();

-- A merge cannot be undone once a quote email was registered while the two
-- contacts were merged for a quote that the undo would return to the absorbed
-- contact (every registered send counts, whatever its result).
create function weft.contact_merge_quote_email(p_merge uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select from weft.contact_merges m
      join weft.contact_merge_moves v
        on v.merge_id = m.id and v.kind = 'quote'
      join weft.quote_email_sends s
        on s.company_id = m.company_id and s.quote_id = v.row_id
      join weft.conversation_threads t
        on t.company_id = s.company_id and t.id = s.thread_id
     where m.id = p_merge
       and s.created_at >= m.merged_at
       and t.contact_id = m.survivor_id
  )
$$;
revoke all on function weft.contact_merge_quote_email(uuid) from public;

-- Whether p_person may read such a moved quote; only then does the refusal name
-- the quote email as its reason.
create function weft.contact_merge_quote_email_seen(p_person uuid, p_merge uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select from weft.contact_merges m
      join weft.contact_merge_moves v
        on v.merge_id = m.id and v.kind = 'quote'
      join weft.quotes q
        on q.company_id = m.company_id and q.id = v.row_id
      join weft.contacts c
        on c.company_id = q.company_id and c.id = q.contact_id
      join weft.quote_email_sends s
        on s.company_id = q.company_id and s.quote_id = q.id
      join weft.conversation_threads t
        on t.company_id = s.company_id and t.id = s.thread_id
     where m.id = p_merge
       and s.created_at >= m.merged_at
       and t.contact_id = m.survivor_id
       and weft.grant_covers(
         p_person, 'quote', 'read', '{title}', q.id, array[c.site_id], c.assignee
       )
  )
$$;
revoke all on function weft.contact_merge_quote_email_seen(uuid, uuid) from public;

create or replace function weft.contact_merge_later_quote(p_merge uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select from weft.quotes q
     where q.deal_id in (
         select v.row_id from weft.contact_merge_moves v
          where v.merge_id = p_merge and v.kind = 'deal'
       )
       and not exists (
         select from weft.contact_merge_moves v
          where v.merge_id = p_merge and v.kind = 'quote' and v.row_id = q.id
       )
  ) or weft.contact_merge_quote_email(p_merge)
$$;

create or replace function weft.contact_merge_problem(p_survivor uuid, p_absorbed uuid, p_undo boolean)
returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  viewer pg_catalog.uuid;
  permitted weft.contact_merges%rowtype;
begin
  perform weft.require_company();
  viewer := weft.require_full_person();
  if coalesce(p_undo, false) then
    if (weft.contact_undoable_merge(viewer, p_survivor, p_absorbed)).id is null then
      permitted := weft.contact_undo_permitted(viewer, p_survivor, p_absorbed);
      if permitted.id is not null
         and not exists (
           select from weft.contact_merge_moves v
            where v.merge_id = permitted.id
              and (
                v.digest is null
                or v.digest is distinct from weft.merge_move_digest(v.kind, v.row_id)
              )
         ) then
        if weft.contact_merge_quote_email_seen(viewer, permitted.id) then
          return 'merge_quote_email';
        end if;
        if weft.contact_merge_later_quote_seen(viewer, permitted.id) then
          return 'merge_quote';
        end if;
      end if;
      return 'merge';
    end if;
    return null;
  end if;
  return weft.contact_merge_reason(viewer, p_survivor, p_absorbed);
end
$$;

-- Permission to send a quote by email: read the quote, update its lines (a
-- seller of that shop; refuses read-only), see the contact's email, and belong
-- to the contact's shop.
create function weft.quote_email_contact_ok(p_person uuid, q weft.quotes) returns boolean
language sql stable set search_path = '' as $$
  select weft.quote_sales_on()
    and weft.mail_enabled()
    and q.status in ('draft', 'accepted')
    and not weft.order_cancelled(q.id)
    and not weft.rights_pending(q.contact_id)
    and exists (
      select from weft_auth.users u
       where u.id = p_person and u.deactivated_at is null
    )
    and exists (
      select from weft.contacts c
       where c.company_id = q.company_id
         and c.id = q.contact_id
         and c.merged_into is null
         and c.erased_at is null
         and c.site_id = any(weft.person_sites(p_person))
         and weft.grant_covers(p_person, 'quote', 'read', '{title,lines}', q.id, array[c.site_id], c.assignee)
         and weft.grant_covers(p_person, 'quote', 'update', '{lines}', q.id, array[c.site_id], c.assignee)
         and 'email' = any(weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee))
    )
$$;
revoke all on function weft.quote_email_contact_ok(uuid, weft.quotes) from public;

-- The connected, active, delegated mailbox of one shop whose operator is active
-- and (for non-test mailboxes) whose mail gateway connector is configured.
create function weft.quote_email_mailbox(p_site uuid) returns weft.mailboxes
language sql stable set search_path = '' as $$
  select b.*
    from weft.mailboxes b
    join weft.conversation_channels c
      on c.company_id = b.company_id and c.id = b.channel_id
   where b.company_id = weft.require_company()
     and b.site_id = p_site
     and c.active
     and b.delegated
     and b.consent_purpose is not null
     and weft.mail_operator(b.operator_id, b.site_id)
     and (
       b.address like '%.test'
       or exists (
         select from weft.connector_keys k
          where k.company_id = b.company_id
            and k.connector = 'conversation_mail'
            and weft.mail_gateway(k.plugin)
            and nullif(btrim(k.origin), '') is not null
       )
     )
   order by b.address, b.channel_id
   limit 1
$$;
revoke all on function weft.quote_email_mailbox(uuid) from public;

-- Operational answer to a quote request: no marketing opt-in is required, but
-- any email opposition (current address or former address of the contact) or
-- revoked consent stops sending.
create function weft.quote_email_refused(p_contact uuid, p_box weft.mailboxes, p_recipient text) returns boolean
language sql stable set search_path = '' as $$
  select exists (
      select from weft.mail_oppositions o
       where o.company_id = p_box.company_id
         and o.address = weft.mail_suppression_key(p_box.company_id, p_recipient)
    )
    or coalesce(weft.mail_opposed_before(p_contact), false)
    or exists (
      select from weft.record_subjects rs
        join weft.plugin_company_records st
          on st.company_id = p_box.company_id and st.id = rs.record_id
        join weft.plugins p
          on p.company_id = p_box.company_id and p.id = st.plugin
        cross join lateral (select p.manifest#>'{data,consentEvidence}' as e) spec
       where rs.company_id = p_box.company_id
         and rs.kind = 'plugin'
         and rs.ended_at is null
         and (
           rs.subject_id = p_contact
           or exists (
             select from weft.contacts c
               join weft.contact_channels a
                 on a.company_id = c.company_id and a.contact_id = c.id
              where c.company_id = p_box.company_id
                and c.id = rs.subject_id
                and c.site_id = p_box.site_id
                and a.kind = 'email'
                and lower(btrim(a.value)) = lower(btrim(p_recipient))
           )
         )
         and st.resource = e->>'state'
         and (e->'purposes') ? p_box.consent_purpose
         and st.value->>(e#>>'{fields,purpose}') = p_box.consent_purpose
         and (st.value->>(e#>>'{fields,revoked}') = 'true'
              or st.value->>(e#>>'{fields,revokedAt}') is not null)
    )
$$;
revoke all on function weft.quote_email_refused(uuid, weft.mailboxes, text) from public;

-- Visibility of a mailbox thread opened by a quote email: follows the thread's
-- contact (as in ordinary conversations). Only the current contact assignee
-- (with mail_reader_ok) or the current mailbox operator (with mail_operator and
-- permission to read the contact in that shop), and never once an erasure
-- request is pending. Nobody else.
create function weft.quote_email_thread_visible(viewer uuid, thread_row weft.conversation_threads) returns boolean
language sql stable set search_path = '' as $$
  select weft.mail_enabled()
    and thread_row.quote_mail
    and thread_row.contact_id is not null
    and exists (
      select from weft.mailboxes b
        join weft.contacts c
          on c.company_id = b.company_id
         and c.id = weft.conversation_contact(thread_row.contact_id)
       where b.company_id = thread_row.company_id
         and b.channel_id = thread_row.channel_id
         and c.merged_into is null
         and c.erased_at is null
         and not weft.rights_pending(c.id)
         and c.site_id = b.site_id
         and b.site_id = any(weft.person_sites(viewer))
         and (
           (c.assignee = viewer and weft.mail_reader_ok(viewer, b.site_id, c.id))
           or (
             b.operator_id = viewer
             and weft.mail_operator(viewer, b.site_id)
             and array['notes', 'email'] <@ weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee)
           )
         )
    )
$$;
revoke all on function weft.quote_email_thread_visible(uuid, weft.conversation_threads) from public;

-- Wipe all quote-email conversations of p_subject on erasure request (even when
-- the quote itself stays in privacy review). Date and result stay on the send
-- row and message status; queued sends become failed with reason 'erased';
-- subject, recipient, body, attachments, alerts and queue markers are removed.
create function weft.quote_email_erase_threads(p_subject uuid) returns void
language plpgsql set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  tids uuid[];
  aids uuid[];
begin
  select array_agg(distinct t.id) into tids
    from weft.conversation_threads t
   where t.company_id = tenant
     and t.quote_mail
     and weft.conversation_contact(t.contact_id) = p_subject;
  if tids is null or cardinality(tids) = 0 then
    return;
  end if;

  delete from weft.conversation_alerts
   where company_id = tenant and thread_id = any(tids);

  select array_agg(distinct x.id) into aids
    from weft.conversation_attachments x
    join weft.conversation_messages m on m.company_id = x.company_id and m.id = x.message_id
   where x.company_id = tenant
     and m.thread_id = any(tids)
     and not exists (
       select from weft.record_subjects rs
        where rs.company_id = tenant
          and rs.kind = 'asset'
          and rs.record_id = x.id
          and rs.ended_at is null
          and rs.subject_id not in (select weft.consent_merge_tree(p_subject))
     );
  if aids is not null and cardinality(aids) > 0 then
    delete from weft.conversation_attachments
     where company_id = tenant and id = any(aids);
    delete from weft.record_subjects
     where company_id = tenant and kind = 'asset' and record_id = any(aids);
    delete from weft.private_assets
     where company_id = tenant and id = any(aids);
  end if;

  update weft.quote_email_sends s
     set failure_reason = 'erased'
    from weft.conversation_messages m
   where s.company_id = tenant
     and m.company_id = tenant
     and m.id = s.message_id
     and s.thread_id = any(tids)
     and m.delivery_status = 'queued';

  update weft.conversation_messages
     set body = '—',
         external_id = null,
         attachment_file_id = null,
         mail_parent = null,
         mail_attachment = null,
         mail_skipped = '{}',
         delivery_status = case when delivery_status = 'queued' then 'failed' else delivery_status end
   where company_id = tenant
     and thread_id = any(tids);

  update weft.conversation_threads
     set peer_name = null,
         peer_address = null,
         peer_phone = null,
         subject = null,
         external_thread_id = null,
         state = 'closed',
         awaiting_reply = false,
         queue_customer_since = null,
         queue_unsent_since = null
   where company_id = tenant
     and id = any(tids);
end $$;
revoke all on function weft.quote_email_erase_threads(uuid) from public;

-- Patch existing functions surgically:
-- 1. conversation_before_queue: quote_mail threads follow quote_email_thread_visible exclusively.
-- 2. mail_peer_now: follow merged contacts on quote_mail threads.
-- 3. mail_prepare: allow the initial outbound quote email only inside quote_email_begin (locale-independent PG_CONTEXT).
-- 4. quote_share_live, quote_share_preview, quote_share_for, quote_share_issue, quote_share_revoke:
--    support print_id protected links while keeping them independent of the ordinary share panel.
-- 5. person_request: include message subject and recipient in person exports.
-- 6. hold_subject: close and wipe quote_mail threads immediately on erasure request.
do $patch$
declare f record; body text;
begin
  for f in select * from (values
    (
      'conversation_before_queue(uuid,weft.conversation_threads)',
      $x$  if exists(select from weft.mailboxes b where b.company_id=tenant and b.channel_id=thread_row.channel_id) then
    return weft.mail_enabled() and thread_row.received_by=viewer and exists($x$,
      $x$  if exists(select from weft.mailboxes b where b.company_id=tenant and b.channel_id=thread_row.channel_id) then
    if thread_row.quote_mail then
      return weft.quote_email_thread_visible(viewer, thread_row);
    end if;
    return weft.mail_enabled() and thread_row.received_by=viewer and exists($x$
    ),
    (
      'mail_peer_now(weft.conversation_threads)',
      $x$where a.company_id=t.company_id and a.contact_id=t.contact_id$x$,
      $x$where a.company_id=t.company_id and (case when t.quote_mail then a.contact_id in (select weft.consent_merge_tree(weft.conversation_contact(t.contact_id))) else a.contact_id=t.contact_id end)$x$
    ),
    (
      'mail_prepare()',
      $x$declare t weft.conversation_threads; addr text;$x$,
      $x$declare t weft.conversation_threads; addr text; stack text;$x$
    ),
    (
      'mail_prepare()',
      $x$ if new.delivery_status<>'sent' or new.attachment_file_id is not null or new.client_key like 'seq:%'
 or weft.mail_allowed(weft.require_web_credential(),t) is not true then raise exception 'reply denied' using errcode='42501'; end if;$x$,
      $x$ if t.quote_mail then
   get diagnostics stack = pg_context;
   if stack like '%weft.quote_email_begin(%' then
     if new.delivery_status<>'sent' or new.attachment_file_id is not null or new.client_key not like 'quote-email:%' then
       raise exception 'reply denied' using errcode='42501';
     end if;
     new.mail_parent:=null;
     new.external_id:='<'||new.id::text||'@'||split_part(addr,'@',2)||'>';
     new.delivery_status:='queued';
     return new;
   end if;
 end if;
 if new.delivery_status<>'sent' or new.attachment_file_id is not null or new.client_key like 'seq:%'
 or weft.mail_allowed(weft.require_web_credential(),t) is not true then raise exception 'reply denied' using errcode='42501'; end if;$x$
    ),
    (
      'quote_share_live(weft.quote_shares)',
      $x$  if p_share.document_id is not null then$x$,
      $x$  if p_share.print_id is not null then
    return exists (
      select from weft.quote_prints p
        join weft.quotes qt on qt.company_id = p.company_id and qt.id = p.quote_id
        join weft.contacts c on c.company_id = qt.company_id and c.id = qt.contact_id
       where p.company_id = p_share.company_id
         and p.id = p_share.print_id
         and p.quote_id = p_share.quote_id
         and p.published_at is not null
         and qt.status in ('draft', 'accepted')
         and not weft.order_cancelled(qt.id)
         and qt.revision = p_share.revision
         and c.merged_into is null
         and c.erased_at is null
         and not weft.rights_pending(qt.contact_id)
    );
  end if;
  if p_share.document_id is not null then$x$
    ),
    (
      'quote_share_preview(uuid,bytea)',
      $x$  if weft.quote_share_authorized(p_asset, p_hash) is not true then$x$,
      $x$  if weft.quote_share_authorized(p_asset, p_hash) is not true then
    if exists (
      select from weft.quote_shares s
        join weft.private_assets a on a.company_id=s.company_id and a.id=s.asset_id
        join weft.quotes q on q.company_id=s.company_id and q.id=s.quote_id
       where s.company_id=weft.require_company() and s.asset_id=p_asset and s.print_id is not null
         and s.revoked_at is null and a.link_hash=p_hash and a.revoked_at is null and a.expires_at>clock_timestamp()
         and (q.status not in ('draft', 'accepted') or weft.order_cancelled(q.id) or q.revision is distinct from s.revision)
    ) then
      return '{"outdated":true}'::jsonb;
    end if;$x$
    ),
    (
      'quote_share_for(uuid)',
      $x$where company_id = q.company_id and quote_id = q.id and revoked_at is null and line_id is null;$x$,
      $x$where company_id = q.company_id and quote_id = q.id and revoked_at is null and line_id is null and print_id is null;$x$
    ),
    (
      'quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)',
      $x$line_id is not distinct from line_key and document_id is not distinct from doc$x$,
      $x$line_id is not distinct from line_key and document_id is not distinct from doc and print_id is null$x$
    ),
    (
      'quote_share_revoke(uuid,uuid)',
      $x$where company_id = q.company_id and quote_id = q.id and revoked_at is null
   for update;$x$,
      $x$where company_id = q.company_id and quote_id = q.id and revoked_at is null and print_id is null
   for update;$x$
    ),
    (
      'quote_share_revoke(uuid,uuid)',
      $x$where company_id=q.company_id and quote_id=q.id and revoked_at is null returning asset_id$x$,
      $x$where company_id=q.company_id and quote_id=q.id and revoked_at is null and print_id is null returning asset_id$x$
    ),
    (
      'person_request(uuid,text)',
      $x$select jsonb_build_object('at',m.sent_at,'body',m.body)$x$,
      $x$select jsonb_build_object('at',m.sent_at,'body',m.body)
      || case when t.subject is null then '{}'::jsonb else jsonb_build_object('subject',t.subject) end
      || case when t.peer_address is null then '{}'::jsonb else jsonb_build_object('recipient',t.peer_address) end$x$
    ),
    (
      'hold_subject(uuid)',
      $x$perform weft.hold_subject_before_documents(p_subject);$x$,
      $x$perform weft.quote_email_erase_threads(p_subject);
  perform weft.hold_subject_before_documents(p_subject);$x$
    ),
    (
      'conversation_record_reply(uuid,uuid,text,text,uuid)',
      $x$  t.contact_id := weft.conversation_contact(t.contact_id);
  if t.contact_id is not null then
    perform weft.bind_subjects(
      'conversation_message',
      msg_id,
      t.contact_id,
      jsonb_build_object('origin', origin_name, 'label', 'uncertain', 'subjects', jsonb_build_array(t.contact_id)),
      false
    );
  end if;$x$,
      $x$  if t.quote_mail and t.contact_id is not null then
    if t.contact_id is distinct from weft.conversation_contact(t.contact_id) then
      insert into weft.record_subjects(company_id, kind, record_id, subject_id, origin, label, restricted)
      values (tenant, 'conversation_message', msg_id, t.contact_id, origin_name, 'uncertain', true);
      if not weft.subjects_visible(viewer, 'conversation_message', msg_id, true) then
        raise exception 'subject denied' using errcode = '42501';
      end if;
    else
      perform weft.bind_subjects(
        'conversation_message',
        msg_id,
        t.contact_id,
        jsonb_build_object('origin', origin_name, 'label', 'uncertain', 'subjects', jsonb_build_array(t.contact_id)),
        false
      );
    end if;
  else
    t.contact_id := weft.conversation_contact(t.contact_id);
    if t.contact_id is not null then
      perform weft.bind_subjects(
        'conversation_message',
        msg_id,
        t.contact_id,
        jsonb_build_object('origin', origin_name, 'label', 'uncertain', 'subjects', jsonb_build_array(t.contact_id)),
        false
      );
    end if;
  end if;$x$
    )
  ) v(name, needle, replacement) loop
    body := pg_get_functiondef(('weft.' || f.name)::regprocedure);
    if (length(body) - length(replace(body, f.needle, ''))) / length(f.needle) <> 1 then
      raise exception 'Unexpected text in %: %', f.name, left(f.needle, 60);
    end if;
    execute replace(body, f.needle, f.replacement);
  end loop;
end $patch$;

-- Replace mail_deliver so replies referencing a quote_mail message join that
-- thread (never by address alone), follow the quote's current contact (merges
-- and merge undos), and alert the current assignee iff quote_email_thread_visible
-- allows them to read it, otherwise alerting the mailbox operator.
create or replace function weft.mail_deliver(mail jsonb) returns boolean
language plpgsql set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  box weft.mailboxes;
  t_row weft.conversation_threads;
  tid uuid;
  mid uuid;
  contact uuid;
  thread_contact uuid;
  qmail boolean := false;
  alert_to uuid;
  c_row weft.contacts;
  originals bytea[];
  file jsonb;
  bytes bytea;
  asset uuid;
  pos int := 0;
  maximum int;
begin
  if mail->>'kind' = 'unprocessed' then return false; end if;
  select array_agg(decode(item->>'data', 'base64') order by n) into originals
    from jsonb_array_elements(mail->'attachments') with ordinality files(item, n);
  perform weft.lock_team(tenant);
  select b.* into box from weft.mailboxes b join weft.conversation_channels c
    on (c.company_id, c.id) = (b.company_id, b.channel_id)
   where b.company_id = tenant and b.address = mail->>'to' and c.active for update of b;
  if not found or not weft.mail_enabled() then return false; end if;
  if mail->>'kind' in ('opposition', 'revocation') then
    insert into weft.mail_oppositions(company_id, address)
      values (tenant, weft.mail_suppression_key(tenant, mail->>'from'))
      on conflict do nothing;
    return true;
  end if;
  if not weft.mail_operator(box.operator_id, box.site_id) then return false; end if;
  if mail->>'kind' = 'bounce' then
    update weft.conversation_messages set delivery_status = 'failed'
     where company_id = tenant and channel_id = box.channel_id
       and external_id = mail->>'id' and direction = 'outbound'
     returning id into mid;
    if found then
      update weft.quote_email_sends
         set failure_reason = 'bounced'
       where company_id = tenant and message_id = mid;
      return true;
    end if;
    return false;
  end if;
  if exists (
    select from weft.conversation_messages
     where company_id = tenant and channel_id = box.channel_id and external_id = mail->>'id'
  ) then return true; end if;
  select t.* into t_row
    from jsonb_array_elements_text(mail->'parents') with ordinality r(ref, n)
    join weft.conversation_messages m
      on m.company_id = tenant and m.channel_id = box.channel_id and m.external_id = r.ref
    join weft.conversation_threads t
      on t.company_id = tenant and t.id = m.thread_id
   where t.mail_verified
     and mail->'authenticated' = 'true'::jsonb
     and t.peer_address = mail->>'from'
     and (t.received_by = box.operator_id or t.quote_mail)
     and t.state = 'open'
     and weft.mail_peer_now(t)
   order by r.n
   limit 1
   for update of t;
  tid := t_row.id;
  contact := t_row.contact_id;
  thread_contact := t_row.contact_id;
  qmail := coalesce(t_row.quote_mail, false);
  if tid is null then
    alert_to := box.operator_id;
    insert into weft.conversation_threads(
      company_id, channel_id, received_by, external_thread_id, peer_address,
      peer_name, subject, awaiting_reply, mail_verified
    ) values (
      tenant, box.channel_id, box.operator_id, mail->>'id', mail->>'from',
      mail->>'from', mail->>'subject', true, coalesce(mail->'authenticated' = 'true'::jsonb, false)
    ) returning id into tid;
  elsif qmail then
    if contact is null then return false; end if;
    contact := weft.conversation_contact(contact);
    select * into c_row from weft.contacts c
     where c.company_id = tenant and c.id = contact
       and c.merged_into is null and c.erased_at is null and not weft.rights_pending(c.id)
       and c.site_id = box.site_id;
    if not found then return false; end if;
    if not exists (
      select from weft.contact_channels a
       where a.company_id = tenant
         and a.contact_id in (select weft.consent_merge_tree(c_row.id))
         and a.kind = 'email' and lower(btrim(a.value)) = lower(btrim(mail->>'from'))
    ) then
      return false;
    end if;
    alert_to := case
      when weft.quote_email_thread_visible(c_row.assignee, t_row) then c_row.assignee
      else box.operator_id
    end;
    update weft.conversation_threads set awaiting_reply = true, last_message_at = clock_timestamp()
     where company_id = tenant and id = tid;
  else
    if contact is not null and not weft.mail_contact_ok(box.operator_id, box.site_id, contact, mail->>'from') then
      return false;
    end if;
    alert_to := box.operator_id;
    update weft.conversation_threads set awaiting_reply = true, last_message_at = clock_timestamp()
     where company_id = tenant and id = tid;
  end if;
  insert into weft.conversation_messages(
    company_id, channel_id, thread_id, direction, external_id, delivery_status, body, origin, label
  ) values (
    tenant, box.channel_id, tid, 'inbound', mail->>'id', 'received', mail->>'body', 'email', 'uncertain'
  ) returning id into mid;
  if thread_contact is not null then
    if qmail and thread_contact is distinct from contact then
      insert into weft.record_subjects(company_id, kind, record_id, subject_id, origin, label, restricted)
      values (tenant, 'conversation_message', mid, thread_contact, 'email', 'uncertain', true);
    else
      perform weft.bind_subjects(
        'conversation_message', mid, thread_contact,
        jsonb_build_object('origin', 'email', 'label', 'uncertain', 'subjects', jsonb_build_array(thread_contact)),
        true
      );
    end if;
  end if;
  maximum := coalesce((select max_bytes from weft.asset_import_limits where company_id = tenant), 67108864);
  for file in select value from jsonb_array_elements(mail->'attachments') loop
    pos := pos + 1;
    bytes := originals[pos];
    if octet_length(bytes) > maximum then
      update weft.conversation_messages set mail_skipped = array_append(mail_skipped, octet_length(bytes)::bigint)
       where company_id = tenant and id = mid;
      continue;
    end if;
    asset := gen_random_uuid();
    insert into weft.private_assets(company_id, id, purpose, media_type, display_name, original, fingerprint, bindings)
      values (tenant, asset, 'operational', 'application/octet-stream', file->>'name', bytes, sha256(bytes), '{}');
    insert into weft.conversation_attachments(company_id, message_id, position, id) values (tenant, mid, pos, asset);
    if thread_contact is not null then
      if qmail and thread_contact is distinct from contact then
        insert into weft.record_subjects(company_id, kind, record_id, subject_id, origin, label, restricted)
        values (tenant, 'asset', asset, thread_contact, 'email', 'uncertain', true);
      else
        perform weft.bind_subjects(
          'asset', asset, thread_contact,
          jsonb_build_object('origin', 'email', 'label', 'uncertain', 'subjects', jsonb_build_array(thread_contact)),
          true
        );
      end if;
    end if;
  end loop;
  update weft.conversation_sequence_enrollments
     set state = 'stopped_reply', next_due_at = null, revision = gen_random_uuid(), updated_at = clock_timestamp()
   where company_id = tenant and thread_id = tid and state in ('active', 'paused');
  insert into weft.conversation_alerts(company_id, recipient_id, thread_id, unread_count)
    values (tenant, alert_to, tid, 1)
    on conflict (company_id, recipient_id, thread_id) do update
      set unread_count = case when weft.conversation_alerts.read_at is null
        then weft.conversation_alerts.unread_count + 1 else 1 end,
        read_at = null,
        created_at = clock_timestamp();
  return true;
end $$;
revoke all on function weft.mail_deliver(jsonb) from public;

-- Register the core action for sending a quote by email.
insert into weft_meta.actions(
  action_id, action_version, target_kind, allow_system, keep_days,
  grant_resource, grant_operation, grant_fields, changes_team
) values (
  'core.quote.emailed', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true
);

-- Read what the quote page needs to offer "Send by email".
-- Every reader of the quote sees every send with date and result; details
-- (recipient, subject, mailbox, thread id, delivery mode) follow current visibility.
create function weft.quote_email_view(p_quote uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  person uuid := weft.require_full_person();
  q weft.quotes;
  c weft.contacts;
  box weft.mailboxes;
  latest_print weft.quote_prints;
  can_send boolean := false;
  can_see_email boolean := false;
  reason text := null;
  recipients text[] := '{}';
  allowed_recipients text[] := '{}';
  latest_send_id uuid := null;
  latest_send_status text := null;
  sends jsonb;
  comp_name text;
begin
  begin
    q := weft.quote_print_quote(person, p_quote);
  exception when sqlstate 'P0002' then
    return null;
  end;
  select * into c from weft.contacts
   where company_id = company and id = q.contact_id and merged_into is null;
  select name into comp_name from weft.companies where id = company;
  select p.* into latest_print from weft.quote_prints p
   where p.company_id = company and p.quote_id = q.id and p.published_at is not null
   order by p.published_at desc, p.id desc
   limit 1;

  can_see_email := c.erased_at is null
    and not weft.rights_pending(c.id)
    and c.site_id = any(weft.person_sites(person))
    and 'email' = any(weft.visible_fields(person, 'contact', c.id, array[c.site_id], c.assignee));

  if not weft.quote_sales_on() then
    reason := 'sales_off';
  elsif not weft.mail_enabled() then
    reason := 'mail_off';
  elsif c.erased_at is not null or weft.rights_pending(c.id) then
    reason := 'erased';
  elsif q.status = 'superseded' then
    reason := 'superseded';
  elsif q.status = 'cancelled' or weft.order_cancelled(q.id) then
    reason := 'cancelled';
  elsif not weft.quote_email_contact_ok(person, q) then
    reason := 'denied';
  elsif latest_print.id is null then
    reason := 'not_published';
  else
    box := weft.quote_email_mailbox(c.site_id);
    if box.channel_id is null then
      reason := 'no_mailbox';
    else
      select coalesce(array_agg(distinct lower(btrim(a.value)) order by lower(btrim(a.value))), '{}')
        into recipients
        from weft.contact_channels a
       where a.company_id = company and a.contact_id = c.id and a.kind = 'email'
         and btrim(a.value) <> '';
      if cardinality(recipients) = 0 then
        reason := 'no_email';
      else
        select coalesce(array_agg(addr order by addr), '{}')
          into allowed_recipients
          from unnest(recipients) addr
         where not weft.quote_email_refused(c.id, box, addr);
        if cardinality(allowed_recipients) = 0 then
          reason := 'refused';
        else
          can_send := true;
        end if;
      end if;
    end if;
  end if;

  select s.id, m.delivery_status into latest_send_id, latest_send_status
    from weft.quote_email_sends s
    join weft.conversation_messages m on m.company_id = s.company_id and m.id = s.message_id
   where s.company_id = company and s.quote_id = q.id
   order by s.created_at desc, s.id desc
   limit 1;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id,
    'messageId', case when vis.can_open then s.message_id else null end,
    'threadId', case when vis.can_open then s.thread_id else null end,
    'printId', case when vis.can_open then s.print_id else null end,
    'printSha256', case when vis.can_open then encode(s.print_sha256, 'hex') else null end,
    'deliveryMode', case when vis.can_open then s.delivery_mode else null end,
    'deliveryStatus', m.delivery_status,
    'failureReason', s.failure_reason,
    'recipient', case when vis.can_open or can_see_email then t.peer_address else null end,
    'mailbox', case when vis.can_open then b.address else null end,
    'subject', case when vis.can_open or can_see_email then t.subject else null end,
    'createdAt', s.created_at,
    'canOpenThread', vis.can_open
  ) order by s.created_at desc, s.id desc), '[]'::jsonb)
    into sends
    from weft.quote_email_sends s
    join weft.conversation_threads t on t.company_id = s.company_id and t.id = s.thread_id
    join weft.conversation_messages m on m.company_id = s.company_id and m.id = s.message_id
    join weft.mailboxes b on b.company_id = s.company_id and b.channel_id = s.channel_id
    cross join lateral (select weft.conversation_thread_visible(person, t) as can_open) vis
   where s.company_id = company
     and s.quote_id = q.id;

  return jsonb_build_object(
    'canSend', can_send,
    'reason', reason,
    'canConfigureMailbox', weft.conversation_owner(person),
    'latestSendId', latest_send_id,
    'latestSendStatus', latest_send_status,
    'mailbox', case when box.channel_id is not null
      then jsonb_build_object('id', box.channel_id, 'address', box.address) end,
    'recipients', to_jsonb(allowed_recipients),
    'print', case when latest_print.id is not null then jsonb_build_object(
      'id', latest_print.id,
      'sha256', encode(latest_print.sha256, 'hex'),
      'byteSize', latest_print.byte_size,
      'language', latest_print.language
    ) end,
    'quote', jsonb_build_object(
      'number', q.number,
      'revision', q.revision,
      'title', q.title,
      'companyName', comp_name,
      'contactName', c.name
    ),
    'sends', sends
  );
end $$;
revoke all on function weft.quote_email_view(uuid) from public;
grant execute on function weft.quote_email_view(uuid) to weft_business;

-- Record one quote email attempt atomically, opening a conversation on the shop
-- mailbox. Rule: for one quote at most one send can still leave. Under the
-- quote lock, registering a new send marks every older queued send as failed,
-- and a repeated attempt meeting a definitive block writes failed with its
-- reason before answering.
create function weft.quote_email_begin(
  p_call uuid,
  p_quote uuid,
  p_print uuid,
  p_revision integer,
  p_recipient text,
  p_subject text,
  p_body text,
  p_client_key text,
  p_mode text,
  p_asset uuid default null,
  p_pdf_bytes bytea default null,
  p_token_hash bytea default null,
  p_file_name text default null,
  p_seen_send uuid default null,
  p_seen_status text default null
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  person uuid := weft.require_full_person();
  q weft.quotes;
  c weft.contacts;
  p weft.quote_prints;
  box weft.mailboxes;
  existing record;
  latest_send uuid := null;
  latest_status text := null;
  seen_status text := nullif(btrim(coalesce(p_seen_status, '')), '');
  fail_reason text := null;
  recipient text := lower(btrim(coalesce(p_recipient, '')));
  subject text := btrim(coalesce(p_subject, ''));
  body text := btrim(coalesce(p_body, ''));
  ckey text := btrim(coalesce(p_client_key, ''));
  tid uuid;
  mid uuid := gen_random_uuid();
  send_id uuid := gen_random_uuid();
  ext_id text;
  share_id uuid := null;
  share_seconds integer := null;
  settings weft.quote_share_settings;
  kept text[];
begin
  perform weft.lock_team(company);
  select * into q from weft.quotes where company_id = company and id = p_quote for update;
  if not found then
    raise exception 'the quote does not exist' using errcode = 'P0002';
  end if;

  if char_length(ckey) between 1 and 120 and ckey !~ '[[:cntrl:]]' then
    select s.id, s.message_id, s.thread_id, s.delivery_mode, s.revision, s.created_at,
           s.failure_reason, m.delivery_status
      into existing
      from weft.quote_email_sends s
      join weft.conversation_messages m on m.company_id = s.company_id and m.id = s.message_id
     where s.company_id = company and s.quote_id = q.id and s.client_key = ckey
     for update of m;
    if found then
      perform weft.team_effect(p_call, 'core.quote.emailed', 'quote', q.id);
      if existing.delivery_status = 'queued' then
        if exists (
          select from weft.quote_email_sends newer
           where newer.company_id = company and newer.quote_id = q.id
             and (newer.created_at, newer.id) > (existing.created_at, existing.id)
        ) then
          fail_reason := 'already_sent';
        elsif not weft.quote_sales_on() then
          fail_reason := 'sales_off';
        elsif not weft.mail_enabled() then
          fail_reason := 'mail_off';
        elsif exists (
          select from weft.contacts k
           where k.company_id = company and k.id = q.contact_id
             and (k.erased_at is not null or weft.rights_pending(k.id))
        ) then
          fail_reason := 'erased';
        elsif q.status = 'superseded' or q.revision is distinct from existing.revision then
          fail_reason := 'superseded';
        elsif q.status = 'cancelled' or weft.order_cancelled(q.id) then
          fail_reason := 'cancelled';
        elsif not weft.quote_email_contact_ok(person, q) then
          fail_reason := 'denied';
        end if;
        if fail_reason is not null then
          update weft.quote_email_sends
             set failure_reason = fail_reason
           where company_id = company and id = existing.id;
          update weft.conversation_messages
             set delivery_status = 'failed'
           where company_id = company and id = existing.message_id;
          kept := array['deduplicated', existing.id::text, 'failed', fail_reason];
          update weft.team_effects e set previous = kept where e.id = p_call;
          return jsonb_build_object(
            'previous', to_jsonb(kept),
            'deduplicated', true,
            'sendId', existing.id,
            'messageId', existing.message_id,
            'threadId', existing.thread_id,
            'deliveryMode', existing.delivery_mode,
            'deliveryStatus', 'failed',
            'failureReason', fail_reason
          );
        end if;
      end if;
      kept := array['deduplicated', existing.id::text];
      update weft.team_effects e set previous = kept where e.id = p_call;
      return jsonb_build_object(
        'previous', to_jsonb(kept),
        'deduplicated', true,
        'sendId', existing.id,
        'messageId', existing.message_id,
        'threadId', existing.thread_id,
        'deliveryMode', existing.delivery_mode,
        'deliveryStatus', existing.delivery_status,
        'failureReason', existing.failure_reason
      );
    end if;
  end if;

  if not weft.quote_sales_on() then
    raise exception 'sales quotes are not enabled' using errcode = '55000';
  end if;
  if not weft.mail_enabled() then
    raise exception 'quote email refused: mail_off' using errcode = '22023';
  end if;
  if not weft.quote_email_contact_ok(person, q) then
    if q.status = 'superseded' then
      raise exception 'quote email refused: superseded' using errcode = '22023';
    elsif q.status = 'cancelled' or weft.order_cancelled(q.id) then
      raise exception 'quote email refused: cancelled' using errcode = '22023';
    elsif exists (select from weft.contacts k where k.company_id = company and k.id = q.contact_id and (k.erased_at is not null or weft.rights_pending(k.id))) then
      raise exception 'quote email refused: erased' using errcode = '22023';
    end if;
    raise exception 'quote email denied' using errcode = '42501';
  end if;
  if q.revision is distinct from p_revision then
    raise exception 'quote email refused: superseded' using errcode = '22023';
  end if;
  perform weft.team_effect(p_call, 'core.quote.emailed', 'quote', q.id);

  if char_length(ckey) not between 1 and 120 or ckey ~ '[[:cntrl:]]' then
    raise exception 'quote email refused: invalid' using errcode = '22023';
  end if;

  -- Two-tab guard: refuse if a newer send of this quote exists or if the last
  -- send's status changed since the page was opened, so the person refreshes
  -- and sees the current state before sending again.
  select s.id, m.delivery_status into latest_send, latest_status
    from weft.quote_email_sends s
    join weft.conversation_messages m on m.company_id = s.company_id and m.id = s.message_id
   where s.company_id = company and s.quote_id = q.id
   order by s.created_at desc, s.id desc
   limit 1;
  if latest_send is distinct from p_seen_send
     or (latest_send is not null and latest_status is distinct from seen_status) then
    raise exception 'quote email refused: already_sent' using errcode = '22023';
  end if;

  if char_length(subject) not between 1 and 200 or subject ~ '[[:cntrl:]]' then
    raise exception 'quote email refused: subject' using errcode = '22023';
  end if;
  if char_length(body) not between 1 and 10000 then
    raise exception 'quote email refused: body' using errcode = '22023';
  end if;
  if p_mode not in ('attachment', 'link') then
    raise exception 'quote email refused: mode' using errcode = '22023';
  end if;

  select * into c from weft.contacts
   where company_id = company and id = q.contact_id and merged_into is null and erased_at is null;
  if not found then
    raise exception 'quote email refused: erased' using errcode = '22023';
  end if;

  select * into p from weft.quote_prints
   where company_id = company and id = p_print and quote_id = q.id and published_at is not null;
  if not found then
    raise exception 'quote email refused: not_published' using errcode = '22023';
  end if;

  -- Attachment mode is allowed only up to the measured 512 KiB cap; larger
  -- stored prints must use the protected link fallback.
  if p_mode = 'attachment' and p.byte_size > 524288 then
    raise exception 'quote email refused: too_large' using errcode = '22023';
  end if;
  if p_mode = 'link' and p.byte_size <= 524288 then
    raise exception 'quote email refused: mode' using errcode = '22023';
  end if;

  box := weft.quote_email_mailbox(c.site_id);
  if box.channel_id is null then
    raise exception 'quote email refused: no_mailbox' using errcode = '22023';
  end if;

  if not exists (
    select from weft.contact_channels a
     where a.company_id = company and a.contact_id = c.id and a.kind = 'email'
       and lower(btrim(a.value)) = recipient
  ) then
    raise exception 'quote email refused: recipient' using errcode = '22023';
  end if;

  if weft.quote_email_refused(c.id, box, recipient) then
    raise exception 'quote email refused: refused' using errcode = '22023';
  end if;

  -- Close every older queued send of this quote under the lock: at most one
  -- send per quote can still leave.
  update weft.quote_email_sends s
     set failure_reason = 'already_sent'
    from weft.conversation_messages m
   where s.company_id = company
     and m.company_id = company
     and s.quote_id = q.id
     and m.id = s.message_id
     and m.delivery_status = 'queued';
  update weft.conversation_messages m
     set delivery_status = 'failed'
    from weft.quote_email_sends s
   where m.company_id = company
     and s.company_id = company
     and s.quote_id = q.id
     and m.id = s.message_id
     and m.delivery_status = 'queued';

  if p_mode = 'link' then
    if p_asset is null or p_pdf_bytes is null or p_token_hash is null
       or pg_catalog.octet_length(p_token_hash) <> 32
       or pg_catalog.octet_length(p_pdf_bytes) <> p.byte_size
       or pg_catalog.sha256(p_pdf_bytes) <> p.sha256 then
      raise exception 'quote email refused: print_mismatch' using errcode = '22023';
    end if;
    settings := weft.quote_share_settings_row();
    share_seconds := settings.seconds;
    share_id := gen_random_uuid();
    insert into weft.private_assets (
      company_id, id, purpose, media_type, display_name, original, fingerprint, bindings
    ) values (
      company, p_asset, 'operational', 'application/pdf',
      coalesce(nullif(btrim(p_file_name), ''), 'quote.pdf'),
      p_pdf_bytes, p.sha256, '{}'
    );
    perform weft.bind_subjects(
      'asset', p_asset, c.id,
      jsonb_build_object('origin', 'record', 'label', 'operational', 'subjects', jsonb_build_array(c.id)),
      true
    );
    insert into weft.quote_shares (
      company_id, id, quote_id, asset_id, issuer, revision, seconds, max_opens,
      fields, source_hash, print_id
    ) values (
      company, share_id, q.id, p_asset, person, q.revision, settings.seconds,
      settings.max_opens, weft.quote_share_default_fields(), p.sha256, p.id
    );
    update weft.private_assets
       set link_hash = p_token_hash,
           expires_at = clock_timestamp() + make_interval(secs => settings.seconds)
     where company_id = company and id = p_asset and revoked_at is null;
    perform weft.asset_trace(p_asset, 'linked');
    update weft.quote_shares s set expires_at = a.expires_at
      from weft.private_assets a
     where s.company_id = company and s.id = share_id
       and a.company_id = company and a.id = p_asset;
  end if;

  ext_id := '<' || mid::text || '@' || split_part(box.address, '@', 2) || '>';

  insert into weft.conversation_threads (
    company_id, channel_id, received_by, contact_id, external_thread_id,
    peer_address, peer_name, subject, awaiting_reply, mail_verified, quote_mail
  ) values (
    company, box.channel_id, coalesce(c.assignee, box.operator_id), c.id, ext_id,
    recipient, c.name, subject, false, true, true
  ) returning id into tid;

  insert into weft.conversation_messages (
    company_id, id, channel_id, thread_id, direction, author_id, client_key,
    delivery_status, body, origin, label, restricted
  ) values (
    company, mid, box.channel_id, tid, 'outbound', person, 'quote-email:' || ckey,
    'sent', body, 'email', 'uncertain', true
  );

  perform weft.bind_subjects(
    'conversation_message', mid, c.id,
    jsonb_build_object('origin', 'email', 'label', 'uncertain', 'subjects', jsonb_build_array(c.id)),
    true
  );

  insert into weft.quote_email_sends (
    company_id, id, quote_id, print_id, print_sha256, revision,
    channel_id, thread_id, message_id, sender_id, delivery_mode, share_id, client_key
  ) values (
    company, send_id, q.id, p.id, p.sha256, q.revision,
    box.channel_id, tid, mid, person, p_mode, share_id, ckey
  );

  kept := array[send_id::text, p.id::text, encode(p.sha256, 'hex'), p_mode];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return jsonb_build_object(
    'previous', to_jsonb(kept),
    'deduplicated', false,
    'sendId', send_id,
    'messageId', mid,
    'threadId', tid,
    'deliveryMode', p_mode,
    'deliveryStatus', 'queued',
    'shareAsset', p_asset,
    'shareSeconds', share_seconds
  );
end $$;
revoke all on function weft.quote_email_begin(uuid, uuid, uuid, integer, text, text, text, text, text, uuid, bytea, bytea, text, uuid, text) from public;
grant execute on function weft.quote_email_begin(uuid, uuid, uuid, integer, text, text, text, text, text, uuid, bytea, bytea, text, uuid, text) to weft_business;

-- Close a caller's own queued send as failed with its reason when a retry hits
-- a permission or sales-barrier block before quote_email_begin can run. Never
-- moves a send to 'uncertain' and never reads or leaks quote details.
create function weft.quote_email_abandon(p_quote uuid, p_client_key text, p_reason text default null)
returns table (
  send_id uuid,
  message_id uuid,
  thread_id uuid,
  delivery_mode text,
  delivery_status text,
  failure_reason text
)
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
  ckey text := btrim(coalesce(p_client_key, ''));
  s weft.quote_email_sends;
  m weft.conversation_messages;
  q weft.quotes;
  reason text := null;
begin
  if char_length(ckey) not between 1 and 120 or ckey ~ '[[:cntrl:]]' then
    return;
  end if;
  perform weft.lock_team(tenant);
  select s_row.* into s
    from weft.quote_email_sends s_row
   where s_row.company_id = tenant
     and s_row.quote_id = p_quote
     and s_row.client_key = ckey
     and s_row.sender_id = viewer;
  if not found then
    return;
  end if;
  select m_row.* into m
    from weft.conversation_messages m_row
   where m_row.company_id = tenant
     and m_row.id = s.message_id
     and m_row.author_id = viewer
   for update;
  if not found then
    return;
  end if;
  if m.delivery_status <> 'queued' then
    return query select s.id, s.message_id, s.thread_id, s.delivery_mode, m.delivery_status, s.failure_reason;
    return;
  end if;
  select * into q from weft.quotes where company_id = tenant and id = s.quote_id;
  if exists (
    select from weft.quote_email_sends newer
     where newer.company_id = tenant and newer.quote_id = s.quote_id
       and (newer.created_at, newer.id) > (s.created_at, s.id)
  ) then
    reason := 'already_sent';
  elsif p_reason = 'sales_off' or not weft.quote_sales_on() then
    reason := 'sales_off';
  elsif not weft.mail_enabled() then
    reason := 'mail_off';
  elsif exists (
    select from weft.contacts k
     where k.company_id = tenant and k.id = q.contact_id
       and (k.erased_at is not null or weft.rights_pending(k.id))
  ) then
    reason := 'erased';
  elsif q.status = 'superseded' or q.revision is distinct from s.revision then
    reason := 'superseded';
  elsif q.status = 'cancelled' or weft.order_cancelled(q.id) then
    reason := 'cancelled';
  elsif not weft.quote_email_contact_ok(viewer, q) then
    reason := 'denied';
  elsif p_reason in ('denied', 'sales_off') then
    reason := p_reason;
  else
    return;
  end if;
  update weft.quote_email_sends
     set failure_reason = reason
   where company_id = tenant and id = s.id;
  update weft.conversation_messages
     set delivery_status = 'failed'
   where company_id = tenant and id = m.id;
  return query select s.id, s.message_id, s.thread_id, s.delivery_mode, 'failed'::text, reason;
end $$;
revoke all on function weft.quote_email_abandon(uuid, text, text) from public;
grant execute on function weft.quote_email_abandon(uuid, text, text) to weft_business;

-- Commit the durable 'uncertain' fence before calling transport. Distinguishes
-- "another attempt is running" (status = 'busy') from definitive preconditions
-- that can never leave (writes 'failed' and returns status = 'failed' + reason),
-- including refusing any send that is not the newest send of its quote.
-- Verifies attachment byte length and SHA-256 against the stored print.
create function weft.quote_email_claim(p_send uuid, p_attachment jsonb)
returns table (
  status text,
  reason text,
  envelope jsonb,
  installation uuid,
  reference uuid,
  origin text,
  key_id text,
  sealed bytea
)
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
  s weft.quote_email_sends;
  m weft.conversation_messages;
  q weft.quotes;
  p weft.quote_prints;
  c weft.contacts;
  t weft.conversation_threads;
  b weft.mailboxes;
  ch weft.conversation_channels;
  k weft.connector_keys;
  fail_reason text := null;
  has_gateway boolean := false;
  env jsonb;
begin
  perform weft.lock_team(tenant);
  select s_row.* into s
    from weft.quote_email_sends s_row
   where s_row.company_id = tenant and s_row.id = p_send and s_row.sender_id = viewer;
  if not found then
    return query select 'denied'::text, 'denied'::text, null::jsonb, null::uuid, null::uuid, null::text, null::text, null::bytea;
    return;
  end if;

  select m_row.* into m
    from weft.conversation_messages m_row
   where m_row.company_id = tenant and m_row.id = s.message_id and m_row.author_id = viewer
   for update;
  if not found then
    return query select 'denied'::text, 'denied'::text, null::jsonb, null::uuid, null::uuid, null::text, null::text, null::bytea;
    return;
  end if;

  if m.delivery_status <> 'queued' then
    return query select
      (case when m.delivery_status = 'uncertain' then 'busy' else m.delivery_status end)::text,
      (case when m.delivery_status = 'failed' then s.failure_reason else null end)::text,
      null::jsonb, null::uuid, null::uuid, null::text, null::text, null::bytea;
    return;
  end if;

  select * into t from weft.conversation_threads where company_id = tenant and id = s.thread_id;
  select * into q from weft.quotes where company_id = tenant and id = s.quote_id;
  select * into p from weft.quote_prints where company_id = tenant and id = s.print_id and quote_id = s.quote_id;
  select * into c from weft.contacts where company_id = tenant and id = q.contact_id;
  select * into b from weft.mailboxes where company_id = tenant and channel_id = s.channel_id;
  select * into ch from weft.conversation_channels where company_id = tenant and id = s.channel_id;
  select k_row.* into k
    from weft.connector_keys k_row
   where k_row.company_id = tenant
     and k_row.connector = 'conversation_mail'
     and weft.mail_gateway(k_row.plugin)
   limit 1;
  has_gateway := k.id is not null and nullif(btrim(k.origin), '') is not null;

  if exists (
    select from weft.quote_email_sends newer
     where newer.company_id = tenant
       and newer.quote_id = s.quote_id
       and (newer.created_at, newer.id) > (s.created_at, s.id)
  ) then
    fail_reason := 'already_sent';
  elsif not weft.quote_sales_on() then
    fail_reason := 'sales_off';
  elsif not weft.mail_enabled() then
    fail_reason := 'mail_off';
  elsif c.id is null or c.erased_at is not null or weft.rights_pending(c.id) then
    fail_reason := 'erased';
  elsif q.status = 'superseded' or q.revision is distinct from s.revision then
    fail_reason := 'superseded';
  elsif q.status = 'cancelled' or weft.order_cancelled(q.id) then
    fail_reason := 'cancelled';
  elsif not coalesce(t.quote_mail, false)
        or c.merged_into is not null
        or c.site_id is distinct from b.site_id
        or not weft.quote_email_contact_ok(viewer, q) then
    fail_reason := 'denied';
  elsif b.channel_id is null
        or not coalesce(ch.active, false)
        or not b.delegated
        or b.consent_purpose is null
        or not weft.mail_operator(b.operator_id, b.site_id)
        or (b.address not like '%.test' and not has_gateway) then
    fail_reason := 'no_mailbox';
  elsif t.peer_address is null or not exists (
    select from weft.contact_channels a
     where a.company_id = tenant and a.contact_id = c.id and a.kind = 'email'
       and lower(btrim(a.value)) = t.peer_address
  ) then
    fail_reason := 'recipient';
  elsif weft.quote_email_refused(c.id, b, t.peer_address) then
    fail_reason := 'refused';
  elsif p.id is null or p.published_at is null or p.sha256 is distinct from s.print_sha256
        or not (
          (
            s.delivery_mode = 'attachment'
            and p_attachment is not null
            and p.byte_size <= 524288
            and pg_catalog.octet_length(pg_catalog.decode(p_attachment->>'data', 'base64')) = p.byte_size
            and pg_catalog.sha256(pg_catalog.decode(p_attachment->>'data', 'base64')) = s.print_sha256
          )
          or (s.delivery_mode = 'link' and p_attachment is null)
        ) then
    fail_reason := 'print_mismatch';
  end if;

  if fail_reason is not null then
    update weft.quote_email_sends
       set failure_reason = fail_reason
     where company_id = tenant and id = s.id;
    update weft.conversation_messages
       set delivery_status = 'failed'
     where company_id = tenant and id = m.id;
    return query select 'failed'::text, fail_reason, null::jsonb, null::uuid, null::uuid, null::text, null::text, null::bytea;
    return;
  end if;

  update weft.conversation_messages
     set delivery_status = 'uncertain',
         mail_attachment = p_attachment
   where company_id = tenant and id = m.id;

  env := jsonb_build_object(
    'from', b.address,
    'to', t.peer_address,
    'id', m.external_id,
    'subject', t.subject,
    'body', m.body,
    'attachment', p_attachment
  );
  return query select 'claimed'::text, null::text, env, k.plugin, k.id, k.origin, k.key_id, k.sealed;
end $$;
revoke all on function weft.quote_email_claim(uuid, jsonb) from public;
grant execute on function weft.quote_email_claim(uuid, jsonb) to weft_business;

-- Final live check before writing to the outbound gateway: compares the
-- envelope against the current contact address and repeats every mutable claim
-- condition (permission, refusal, erasure, shop, quote, print, mailbox, gateway).
create function weft.quote_email_live(
  p_send uuid,
  p_ref uuid,
  p_from text,
  p_to text,
  p_subject text,
  p_body text
) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
begin
  perform weft.lock_team(tenant);
  return exists (
    select from weft.quote_email_sends s
      join weft.conversation_messages m on m.company_id = s.company_id and m.id = s.message_id
      join weft.quotes q on q.company_id = s.company_id and q.id = s.quote_id
      join weft.quote_prints p
        on p.company_id = s.company_id and p.id = s.print_id
       and p.quote_id = s.quote_id and p.published_at is not null
      join weft.contacts c on c.company_id = q.company_id and c.id = q.contact_id
      join weft.conversation_threads t on t.company_id = s.company_id and t.id = s.thread_id
      join weft.mailboxes b on b.company_id = s.company_id and b.channel_id = s.channel_id
      join weft.conversation_channels ch on ch.company_id = b.company_id and ch.id = b.channel_id
      join weft.connector_keys k
        on k.company_id = tenant and k.id = p_ref
       and k.connector = 'conversation_mail' and weft.mail_gateway(k.plugin)
       and nullif(btrim(k.origin), '') is not null
     where s.company_id = tenant
       and s.id = p_send
       and s.sender_id = viewer
       and m.author_id = viewer
       and m.delivery_status = 'uncertain'
       and not exists (
         select from weft.quote_email_sends newer
          where newer.company_id = tenant
            and newer.quote_id = s.quote_id
            and (newer.created_at, newer.id) > (s.created_at, s.id)
       )
       and t.quote_mail
       and ch.active
       and b.delegated
       and b.consent_purpose is not null
       and weft.mail_operator(b.operator_id, b.site_id)
       and weft.quote_email_contact_ok(viewer, q)
       and q.revision = s.revision
       and p.sha256 = s.print_sha256
       and c.merged_into is null
       and c.erased_at is null
       and not weft.rights_pending(c.id)
       and c.site_id = b.site_id
       and b.address = p_from
       and t.peer_address = p_to
       and t.subject = p_subject
       and m.body = p_body
       and exists (
         select from weft.contact_channels a
          where a.company_id = tenant and a.contact_id = c.id and a.kind = 'email'
            and lower(btrim(a.value)) = lower(btrim(p_to))
       )
       and not weft.quote_email_refused(c.id, b, p_to)
  );
end $$;
revoke all on function weft.quote_email_live(uuid, uuid, text, text, text, text) from public;
grant execute on function weft.quote_email_live(uuid, uuid, text, text, text, text) to weft_business;

-- Mark a claimed quote email as failed when pre-transport checks refuse before
-- any network request leaves. Never used after a transport call starts.
create function weft.quote_email_fail(p_send uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
begin
  update weft.conversation_messages m
     set delivery_status = 'failed'
    from weft.quote_email_sends s
   where m.company_id = tenant
     and s.company_id = tenant
     and s.id = p_send
     and m.id = s.message_id
     and s.sender_id = viewer
     and m.author_id = viewer
     and m.delivery_status = 'uncertain';
end $$;
revoke all on function weft.quote_email_fail(uuid) from public;
grant execute on function weft.quote_email_fail(uuid) to weft_business;

-- Mark a claimed quote email as sent once the transport confirmed delivery.
create function weft.quote_email_finish(p_send uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_full_person();
begin
  update weft.conversation_messages m
     set delivery_status = 'sent'
    from weft.quote_email_sends s
   where m.company_id = tenant
     and s.company_id = tenant
     and s.id = p_send
     and m.id = s.message_id
     and s.sender_id = viewer
     and m.author_id = viewer
     and m.delivery_status = 'uncertain';
end $$;
revoke all on function weft.quote_email_finish(uuid) from public;
grant execute on function weft.quote_email_finish(uuid) to weft_business;
