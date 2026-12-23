// SPDX-License-Identifier: AGPL-3.0-only
// The first step of a restored copy. Only the owners enter, and the database
// refuses to the web everything that reaches another person or a provider.
// Closing the review gives it all back in one transaction.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { hashResetToken, resetLink, resetLinkKey, resetToken } from "./password-reset.ts";
import { resetFactor, SUSPENDED, voidPasswords } from "./recovery-state.ts";
import { BUSINESS_ROLE, RUNTIME_ROLE } from "./roles.ts";

/**
 * What the two web roles may not call during a review. Every function that
 * works without a signed-in person is here, or a test names why it may stay.
 */
export const CLOSED: Record<string, readonly string[]> = {
  [BUSINESS_ROLE]: [
    // Public pages, links and signatures.
    "asset_link",
    "consent_answer",
    "consent_issue",
    "knowledge_public",
    "prove_signing",
    "quote_share_issue",
    "quote_share_preview",
    "quote_sign_start",
    "quote_sign_view",
    // What other systems send in.
    "conversation_message_receive",
    "inbound_accept",
    "inbound_attempt",
    "meta_inbound",
    "sms_webhook_apply",
    "sms_webhook_load",
    "wa_ingest",
    "web_receive",
    // What leaves.
    "connector_response",
    "conversation_message_send",
    "conversation_sequence_enroll",
    "conversation_sequences_run_now",
    "effect_start",
    "quote_letter_begin_send",
    "sms_send_start",
    "sms_test_start",
    "wa_credentials",
    "wa_dispatch",
    "web_send",
    // Assistants.
    "assistant_key_form",
    "assistant_key_issue",
    "oauth_consent_issue",
    "oauth_continue",
    "push_subscribe",
    // Other people.
    "import_session_open",
    "team_create_person",
    "team_reactivate_person",
  ],
  [RUNTIME_ROLE]: [
    "oauth_client",
    "oauth_redeem",
    "oauth_register",
    "oauth_rotate",
    "request_password_reset",
  ],
};
const DOOR = "weft.team_reactivate_person(uuid,uuid)";

async function setClosed(client: pg.ClientBase, closed: boolean) {
  for (const [role, names] of Object.entries(CLOSED)) {
    const { rows } = await client.query<{ command: string }>(
      `select format('${closed ? "revoke" : "grant"} execute on function %s ${closed ? "from" : "to"} ${role}',oid::regprocedure) as command
         from pg_proc where pronamespace='weft'::regnamespace and proname=any($1)`,
      [names],
    );
    for (const { command } of rows) await client.query(command);
  }
}

export const startReview = (client: pg.ClientBase) => setClosed(client, true);

/** The privileges are the state: no file or setting can disagree with them. */
export async function inReview(client: pg.ClientBase): Promise<boolean> {
  const { rows } = await client.query<{ open: boolean }>(
    `select has_function_privilege('${BUSINESS_ROLE}','${DOOR}','execute') as open`,
  );
  return rows[0]?.open !== true;
}

/** Work that stays inside the database. A kind nobody listed counts as outside work. */
export const INTERNAL = [
  "core.index.build",
  "core.contact_custom_type.index_requested",
  "core.ping",
];
type Source = { what: string; from: string; kind: string; when: string; cancel: string };
/** Everything that waits and would reach somebody. A test lists the other tables with a due time. */
export const WAITING: Source[] = [
  {
    what: "job",
    from: "weft.jobs",
    kind: "kind",
    when: "state in ('queued','leased','failed') and kind<>all($1::text[])",
    cancel:
      "state='dead',last_error=null,lease_owner=null,lease_expires_at=null,finished_at=clock_timestamp()",
  },
  {
    what: "next job",
    from: "weft.outbox",
    kind: "kind",
    when: "dispatched_at is null and kind<>all($1::text[])",
    cancel: "dispatched_at=clock_timestamp()",
  },
  {
    what: "timer",
    from: "weft.schedules",
    kind: "kind",
    when: "state='active' and kind<>all($1::text[])",
    cancel: "state='paused'",
  },
  {
    what: "message",
    from: "weft.external_effects",
    kind: "coalesce(payload->>'template',payload->>'kind','other')",
    when: "state='pending'",
    cancel: "state='failed',updated_at=clock_timestamp()",
  },
  {
    what: "conversation message",
    from: "weft.conversation_messages",
    kind: "origin",
    when: "direction='outbound' and delivery_status='queued'",
    cancel: "delivery_status='failed'",
  },
  {
    what: "sequence",
    from: "weft.conversation_sequence_enrollments",
    kind: "channel_kind",
    when: "state='active'",
    cancel:
      "state='stopped_manual',next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()",
  },
  {
    what: "plugin job",
    from: "weft.plugin_jobs",
    kind: "job_key",
    when: "state='queued'",
    cancel: "state='cancelled'",
  },
];
const LABEL = (source: Source) => `'${source.what}: '||${source.kind}`;

export type Review = {
  waiting: { kind: string; count: number }[];
  people: { id: string; name: string; email: string; roles: string[] }[];
  /** An active owner has a complete sign-in in this copy. */
  owner: boolean;
  /** Active owners with a second factor and no recovery code. */
  codes: number;
};

export async function readReview(client: pg.ClientBase): Promise<Review> {
  const waiting: Review["waiting"] = [];
  for (const source of WAITING)
    waiting.push(
      ...(
        await client.query<{ kind: string; count: number }>(
          `select ${LABEL(source)} as kind,count(*)::integer as count from ${source.from}
             where ${source.when} and $1::text[] is not null group by 1 order by 1`,
          [INTERNAL],
        )
      ).rows,
    );
  const { rows } = await client.query<Omit<Review, "waiting">>(`select
    coalesce((select jsonb_agg(jsonb_build_object('id',u.id,'name',u.name,'email',u.email,'roles',
      array(select coalesce(r.ready_key,r.name) from weft.user_roles m join weft.roles r on r.id=m.role_id where m.user_id=u.id order by 1))
      order by u.name,u.id) from weft_auth.users u where u.deactivated_at='${SUSPENDED}'),'[]') as people,
    exists(select from weft_auth.sessions s join weft_auth.users u on u.id=s.user_id and u.deactivated_at is null
      join weft.user_roles m on m.user_id=u.id join weft.roles r on r.id=m.role_id and r.ready_key='owner'
      where s.expires_at>clock_timestamp() and s.credential_version=u.credential_version
        and weft.session_full(u.id,s.second_factor_at,u.two_factor_enabled,s.first_factor)) as owner,
    (select count(*)::integer from weft_auth.users u where u.deactivated_at is null and u.two_factor_enabled
      and not exists(select from weft_auth.recovery_codes c where c.user_id=u.id and c.used_at is null)) as codes`);
  if (!rows[0]) throw new Error("No review");
  return { ...rows[0], waiting };
}

export type Decision = {
  /** The kinds of waiting work that may continue. Every other kind is cancelled. */
  release: string[];
  /** The people who may enter again. */
  enter: string[];
};

/** The trace of a step only the recovery commands take. */
async function record(client: pg.ClientBase, action: string, kind: string, target: string) {
  await client.query(
    `insert into weft.audit_facts(company_id,id,outcome,actor_kind,actor_name,via,action_id,action_version,target_kind,target_id)
       values (weft.require_company(),$1,'succeeded','system','recovery','cli',$2,1,$3,$4)`,
    [randomUUID(), action, kind, target],
  );
}

export async function closeReview(client: pg.ClientBase, company: string, decision: Decision) {
  await client.query("select weft.lock_team($1)", [company]);
  if (!(await inReview(client))) throw new Error("No review is open");
  const seen = await readReview(client);
  if (!seen.owner) throw new Error("No owner has signed in to this copy");
  const kinds = new Set(seen.waiting.map((item) => item.kind));
  const people = new Set(seen.people.map((person) => person.id));
  if (
    decision.release.some((kind) => !kinds.has(kind)) ||
    decision.enter.some((person) => !people.has(person))
  )
    throw new Error("The review changed. Start it again");
  for (const source of WAITING)
    await client.query(
      `update ${source.from} set ${source.cancel} where ${source.when} and $1::text[] is not null and ${LABEL(source)}<>all($2::text[])`,
      [INTERNAL, decision.release],
    );
  await client.query(
    "update weft_auth.users set deactivated_at=null where id=any($1::uuid[]) and deactivated_at='infinity'",
    [decision.enter],
  );
  for (const person of decision.enter)
    await record(client, "core.recovery.person_admitted", "user", person);
  await client.query(
    `update weft_auth.users set deactivated_at=clock_timestamp(),credential_version=credential_version+1 where deactivated_at='${SUSPENDED}'`,
  );
  await setClosed(client, false);
  await record(client, "core.recovery.review_closed", "company", company);
}

export async function activeOwners(client: pg.ClientBase) {
  return (
    await client.query<{ id: string; name: string; email: string }>(
      `select u.id,u.name,u.email from weft_auth.users u where u.deactivated_at is null and exists(
         select from weft.user_roles m join weft.roles r on r.id=m.role_id and r.ready_key='owner' where m.user_id=u.id)
         order by u.name,u.id`,
    )
  ).rows;
}

/** How long the link of {@link renewOwner} works: a day, the most the page accepts. */
const LINK_MINUTES = 1440;

/**
 * A new sign-in for an active owner: the old password, authenticator and
 * recovery codes stop, and the link asks for new ones.
 */
export async function renewOwner(
  client: pg.ClientBase,
  owner: string,
  secret: string,
  page: string,
): Promise<string> {
  await client.query("select weft.lock_team(weft.require_company())");
  if (!(await activeOwners(client)).some((person) => person.id === owner))
    throw new Error("Not an active owner");
  await client.query("delete from weft_auth.sessions where user_id=$1", [owner]);
  await client.query("delete from weft_auth.account_locks where user_id=$1", [owner]);
  await resetFactor(client, [owner]);
  await voidPasswords(client, [owner]);
  await client.query(
    "update weft_auth.password_resets set revoked_at=clock_timestamp() where user_id=$1 and used_at is null and revoked_at is null",
    [owner],
  );
  // The page refuses a link that is older than the credentials, so the link
  // carries the time after the change and not the start of the transaction.
  const reset = randomUUID();
  const token = resetToken(resetLinkKey(secret), reset);
  await client.query(
    `with person as (update weft_auth.users set credential_version=credential_version+1,updated_at=clock_timestamp()
         where id=$2 returning credential_version)
       insert into weft_auth.password_resets(id,user_id,token_hash,credential_version,created_at,expires_at)
       select $1,$2,$3,credential_version,clock_timestamp(),clock_timestamp()+make_interval(mins=>$4) from person`,
    [reset, owner, hashResetToken(token), LINK_MINUTES],
  );
  await record(client, "core.recovery.owner_renewed", "user", owner);
  return resetLink(page, token);
}

/** Nobody can manage the copy: a new person takes the path of the first owner. */
export async function reopenSetup(client: pg.ClientBase, company: string) {
  await client.query("select weft.lock_team($1)", [company]);
  if ((await activeOwners(client)).length > 0) throw new Error("An owner is active");
  await client.query(
    "update weft.install_codes set used_at=null,owner_user_id=null,revoked_at=clock_timestamp() where used_at is not null",
  );
  await record(client, "core.recovery.setup_reopened", "company", company);
}
