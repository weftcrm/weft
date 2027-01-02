// SPDX-License-Identifier: AGPL-3.0-only
// The first step of a restored copy. The edge lets nobody in without the secret
// of the console, and nobody is active until that console admits an owner. The
// phase and every decision of the review commit together.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { hashResetToken, resetLink, resetLinkKey, resetToken } from "./password-reset.ts";
import { HELD, OWNER, resetFactor, SUSPENDED, voidPasswords } from "./recovery-state.ts";

export type Phase = "open" | "review";

/** Transactional, and part of every backup. The operator refuses any other value. */
export async function setPhase(client: pg.ClientBase, phase: Phase) {
  await client.query(`comment on schema weft_meta is '${phase}'`);
}

async function currentPhase(client: pg.ClientBase): Promise<string | null | undefined> {
  const { rows } = await client.query<{ phase: string | null }>(
    "select obj_description('weft_meta'::regnamespace,'pg_namespace') as phase",
  );
  return rows[0]?.phase;
}

export async function inReview(client: pg.ClientBase): Promise<boolean> {
  return (await currentPhase(client)) === "review";
}

/** Only `open`, or no phase as in an installation without the operator, lets anything expire. */
export async function mayExpire(client: pg.ClientBase): Promise<boolean> {
  const phase = await currentPhase(client);
  return phase === null || phase === "open";
}

/** Work that stays inside the database. A kind nobody listed counts as outside work. */
export const INTERNAL = [
  "core.index.build",
  "core.contact_custom_type.index_requested",
  "core.ping",
];
type Source = {
  what: string;
  from: string;
  kind: string;
  at: string;
  when: string;
  cancel: string;
};
/** Everything that waits for a worker or for a setting. A test names every other mark of waiting work. */
export const WAITING: Source[] = [
  {
    what: "job",
    from: "weft.jobs",
    kind: "kind",
    at: "created_at",
    when: "state in ('queued','leased','failed') and kind<>all($1::text[])",
    cancel:
      "state='dead',last_error=null,lease_owner=null,lease_expires_at=null,finished_at=clock_timestamp()",
  },
  {
    what: "next job",
    from: "weft.outbox",
    kind: "kind",
    at: "created_at",
    when: "dispatched_at is null and kind<>all($1::text[])",
    cancel: "dispatched_at=clock_timestamp()",
  },
  {
    what: "timer",
    from: "weft.schedules",
    kind: "kind",
    at: "next_run_at",
    when: "state='active' and kind<>all($1::text[])",
    cancel: "state='paused'",
  },
  {
    what: "message",
    from: "weft.external_effects",
    kind: "coalesce(payload->>'template',payload->>'kind','other')",
    at: "created_at",
    when: "state='pending'",
    cancel: "state='failed',updated_at=clock_timestamp()",
  },
  {
    what: "conversation message",
    from: "weft.conversation_messages",
    kind: "origin",
    at: "created_at",
    when: "direction='outbound' and delivery_status='queued'",
    cancel: "delivery_status='failed'",
  },
  {
    what: "RECEIVED attachment",
    from: "weft.conversation_messages",
    kind: "'whatsapp'",
    at: "created_at",
    when: "direction='inbound' and wa_media is not null and not imported",
    // The conversation says that the file never arrived, as for one over the limit.
    cancel:
      "wa_media=null,wa_lease=null,wa_filename=null,wa_mime=null,mail_skipped=array[67108865::bigint]",
  },
  {
    what: "RECEIVED email",
    from: "weft.connector_inbox",
    kind: "'email'",
    at: "received_at",
    when: "mail_pending",
    cancel: "mail_pending=false,payload=''::bytea",
  },
  {
    what: "sequence",
    from: "weft.conversation_sequence_enrollments",
    kind: "channel_kind",
    at: "next_due_at",
    when: "state='active'",
    cancel:
      "state='stopped_manual',next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()",
  },
  {
    what: "plugin job",
    from: "weft.plugin_jobs",
    kind: "job_key",
    at: "null",
    when: "state='queued'",
    cancel: "state='cancelled'",
  },
  {
    what: "RECEIVED message",
    from: "weft.wa_events",
    kind: "'whatsapp'",
    at: "created_at",
    when: "payload is not null",
    cancel: "payload=null,media_bytes=null,media_lease=null",
  },
  {
    what: "RECEIVED lead",
    from: "weft.meta_requests",
    kind: "'meta'",
    at: "arrived",
    when: "lead is not null and details is null",
    cancel: "lead=null,page=null,form=null,queued=false,authorized=null,lease=null",
  },
  {
    what: "RECEIVED website request",
    from: "weft.web_requests",
    kind: "'website'",
    at: "arrived",
    when: "contact is null and details is not null",
    cancel: "details=null",
  },
];

type Person = { id: string; name: string; email: string; roles: string[] };
export type Review = {
  waiting: { id: string; kind: string; at: string | null }[];
  /** Suspended people who are not owners. */
  people: Person[];
  /** Owners the console admitted, and owners who are still suspended. */
  owners: { id: string; name: string; email: string; active: boolean }[];
  /** An active owner has a complete sign-in in this copy. */
  owner: boolean;
  /** Active owners with a second factor and no recovery code. */
  codes: number;
  /** What nobody can read as its holder until somebody assigns it again. */
  custody: Record<string, number>;
};

export async function readReview(client: pg.ClientBase): Promise<Review> {
  const custody = HELD.map(
    ({ table, column }) =>
      `select '${table}' as name,count(*)::integer as n from weft.${table} where ${column}=weft.technical_holder()`,
  );
  const { rows } = await client.query<Review>(
    `with waiting as (${WAITING.map(
      (source, i) =>
        `select ${i} as i,'${source.from}:'||id as id,'${source.what}: '||${source.kind} as kind,${source.at}::timestamptz as at
           from ${source.from} where ${source.when}`,
    ).join(" union all ")}),
     people as (select u.id,u.name,u.email,u.deactivated_at is null as active,${OWNER} as owner from weft_auth.users u
       where u.deactivated_at is null or u.deactivated_at='${SUSPENDED}')
     select coalesce((select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'at',at) order by i,kind,at,id) from waiting),'[]') as waiting,
      coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',name,'email',email,'roles',
        array(select coalesce(r.ready_key,r.name) from weft.user_roles m join weft.roles r on r.id=m.role_id where m.user_id=p.id order by 1))
        order by name,p.id) from people p where not owner and not active),'[]') as people,
      coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'email',email,'active',active) order by name,id)
        from people where owner),'[]') as owners,
      exists(select from weft_auth.sessions s join people p on p.id=s.user_id and p.owner and p.active
        join weft_auth.users u on u.id=p.id where s.expires_at>clock_timestamp() and s.credential_version=u.credential_version
          and weft.session_full(u.id,s.second_factor_at,u.two_factor_enabled,s.first_factor)) as owner,
      (select count(*)::integer from weft_auth.users u where u.deactivated_at is null and u.two_factor_enabled
        and not exists(select from weft_auth.recovery_codes c where c.user_id=u.id and c.used_at is null)) as codes,
      (select coalesce(jsonb_object_agg(name,n),'{}') from (select name,sum(n) as n from (${custody.join(" union all ")}) c
        group by name having sum(n)>0) t) as custody`,
    [INTERNAL],
  );
  if (!rows[0]) throw new Error("No review");
  return rows[0];
}

export type Decision = {
  /** Every waiting row the person saw. */
  shown: string[];
  /** The rows that may go on. The others are cancelled. */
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
  const waiting = new Set(seen.waiting.map((item) => item.id));
  const people = new Set(seen.people.map((person) => person.id));
  const shown = new Set(decision.shown);
  if (
    shown.size !== waiting.size ||
    decision.shown.some((id) => !waiting.has(id)) ||
    decision.release.some((id) => !shown.has(id)) ||
    decision.enter.some((person) => !people.has(person))
  )
    throw new Error("The review changed. Start it again");
  const cancelled = decision.shown.filter((id) => !decision.release.includes(id));
  for (const { from, when, cancel } of WAITING)
    await client.query(
      `update ${from} set ${cancel} where $1::text[] is not null and ${when} and '${from}:'||id=any($2::text[])`,
      [INTERNAL, cancelled],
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
  // Finalize lost owners while the team is still locked and before any
  // suspended account can be admitted again. Earlier copies have no holds.
  if (
    (await client.query("select to_regprocedure('weft.sequence_guard(uuid)') as guard")).rows[0]
      ?.guard
  )
    await client.query("select weft.sequence_guard(null)");
  await setPhase(client, "open");
  await record(client, "core.recovery.review_closed", "company", company);
}

/** How long the link of {@link renewOwner} works: a day, the most the page accepts. */
const LINK_MINUTES = 1440;

/**
 * A new sign-in for one owner: the old password, authenticator and recovery
 * codes stop, and the link asks for new ones. In a review this is the only way
 * in. A dismissed owner stays out.
 */
export async function renewOwner(
  client: pg.ClientBase,
  owner: string,
  secret: string,
  page: string,
): Promise<string> {
  await client.query("select weft.lock_team(weft.require_company())");
  const { owners } = await readReview(client);
  if (!owners.some((person) => person.id === owner)) throw new Error("Not an owner of this copy");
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
    `with person as (update weft_auth.users set deactivated_at=null,credential_version=credential_version+1,updated_at=clock_timestamp()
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
  if ((await readReview(client)).owners.some((person) => person.active))
    throw new Error("An owner is active");
  await client.query(
    "update weft.install_codes set used_at=null,owner_user_id=null,revoked_at=clock_timestamp() where used_at is not null",
  );
  await record(client, "core.recovery.setup_reopened", "company", company);
}
