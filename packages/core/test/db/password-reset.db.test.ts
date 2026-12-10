// SPDX-License-Identifier: AGPL-3.0-only
// Password reset against a real database (slice S08): a request does the same
// work for every address, a failure included: one action that queues one outbox
// row with the hash of the address, and no read of an account. The worker's job
// issues the link, keeps only the hash of its token, and writes the mail as an
// external effect in the same transaction; two requests for one person run one
// after the other there, and the newer link replaces the older; a link works once, also when used twice at once; a newer link,
// a completed reset or the clock retires the older one; a reset that fails
// halfway keeps nothing; a completed reset raises the credential version and
// closes every session, and the database refuses a session issued under the
// old version, so a sign-in that checked the old password while the reset ran
// gets none. The worker sends the mail through the local SMTP stub, and the
// token appears in the mail and nowhere else: not in the database, not in the
// action log, not on the console.
//
// The assertions hand the matcher booleans, counts and fixed labels, never a
// token or a hash: a failing test prints nothing a CI log should not keep.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ActionFailedError,
  type ClaimedJob,
  completePasswordReset,
  createPool,
  credentialVersionOf,
  deliverPendingEffects,
  hashResetToken,
  isResetLinkUsable,
  issueRequestedReset,
  JOBS_ROLE,
  type MailSettings,
  mailSetup,
  PASSWORD_RESET_JOB,
  passwordResetJobs,
  RESET_REQUEST_MAX_AGE_MINUTES,
  RESET_TOKEN,
  RUNTIME_ROLE,
  requestPasswordReset,
  resetLinkKey,
  resetToken,
  runOnce,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  mailText,
  type SmtpStub,
  startSmtpStub,
  type TestDatabase,
} from "../../src/testing.ts";

const AUTH_SECRET = randomBytes(32).toString("base64url");
const links = resetLinkKey(AUTH_SECRET);
const LINK_BASE = "http://localhost:3000/reset-password";

let database: TestDatabase;
let runtime: pg.Pool;
let other: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let company: string;
let sequence = 0;

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = createPool(database.urlFor(RUNTIME_ROLE));
  other = createPool(database.urlFor(RUNTIME_ROLE));
  jobs = createPool(database.urlFor(JOBS_ROLE), { role: JOBS_ROLE });
  admin = await database.connect("admin");
  company = randomUUID();
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
});

afterAll(async () => {
  await runtime?.end();
  await other?.end();
  await jobs?.end();
  await database?.drop();
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface Person {
  id: string;
  email: string;
}

/** A person with a password, as the first owner (S06) or a later sign-up has one. */
async function person(): Promise<Person> {
  sequence++;
  const email = `giulia.${sequence}@example.test`;
  const user = await admin.query<{ id: string }>(
    "insert into weft_auth.users (name, email) values ('Giulia', $1) returning id",
    [email],
  );
  const id = user.rows[0]?.id as string;
  await admin.query(
    `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
     values ($1, $2, 'credential', 'the old hash')`,
    [id, id],
  );
  return { id, email };
}

/** A session issued under the person's current credential version, as sign-in issues it. */
async function session(userId: string, version?: number): Promise<string> {
  const result = await admin.query<{ id: string }>(
    `insert into weft_auth.sessions (user_id, token, expires_at, credential_version)
     select $1, $2, now() + interval '1 day', coalesce($3, u.credential_version)
       from weft_auth.users u where u.id = $1
     returning id`,
    [userId, randomBytes(24).toString("base64url"), version ?? null],
  );
  return result.rows[0]?.id as string;
}

/** Asks for a link, as the page does: the request is only queued. */
async function ask(email: string, locale: "en" | "it" = "it"): Promise<void> {
  await requestPasswordReset(runtime, company, { email, locale, linkBase: LINK_BASE });
}

/** Runs the worker's jobs until none is left, and returns how each one ended. */
async function issueQueued(): Promise<string[]> {
  const handlers = passwordResetJobs(links);
  const ended: string[] = [];
  for (;;) {
    const pass = await runOnce(jobs, company, { handlers });
    if (pass.claimed === null) break;
    const job = await admin.query<{ state: string; last_error: string | null }>(
      "select state, last_error from weft.jobs where id = $1",
      [pass.claimed],
    );
    const row = job.rows[0];
    ended.push(row?.last_error ? `${row.state}: ${row.last_error}` : (row?.state ?? "missing"));
  }
  return ended;
}

/** Claims the next job as `owner`, without running it: the claim holds it for 30 seconds. */
async function claim(owner: string): Promise<ClaimedJob> {
  const pass = await runOnce(jobs, company, { owner, stopAfterClaim: true });
  const job = await admin.query<{ kind: string; payload: unknown; attempts: number }>(
    "select kind, payload, attempts from weft.jobs where id = $1",
    [pass.claimed],
  );
  const row = job.rows[0];
  if (pass.claimed === null || row === undefined) throw new Error("no job to claim");
  return { id: pass.claimed, kind: row.kind, payload: row.payload, owner, attempt: row.attempts };
}

/** Asks for a link and lets the worker issue it. */
async function request(who: Person, locale: "en" | "it" = "it"): Promise<void> {
  await ask(who.email, locale);
  expect((await issueQueued()).join(" "), "jobs").toBe("succeeded");
}

/** Rows a request may write, and rows only the worker writes. */
async function written(): Promise<{
  outbox: number;
  companyFacts: number;
  links: number;
  mails: number;
}> {
  const result = await admin.query(
    `select (select count(*)::int from weft.outbox) as outbox,
            (select count(*)::int from weft.audit_facts where target_kind = 'company') as "companyFacts",
            (select count(*)::int from weft_auth.password_resets) as links,
            (select count(*)::int from weft.external_effects) as mails`,
  );
  return result.rows[0];
}

/** The token of the person's newest link, derived again as the worker derives it. */
async function newestToken(userId: string): Promise<string> {
  const result = await admin.query<{ id: string }>(
    "select id from weft_auth.password_resets where user_id = $1 order by created_at desc, id limit 1",
    [userId],
  );
  return resetToken(links, result.rows[0]?.id as string);
}

async function state(userId: string): Promise<{
  version: number;
  password: string;
  sessions: number;
  open: number;
  used: number;
}> {
  const result = await admin.query(
    `select u.credential_version as version,
            (select a.password from weft_auth.accounts a
              where a.user_id = u.id and a.provider_id = 'credential') as password,
            (select count(*)::int from weft_auth.sessions s where s.user_id = u.id) as sessions,
            (select count(*)::int from weft_auth.password_resets r
              where r.user_id = u.id and r.used_at is null and r.revoked_at is null) as open,
            (select count(*)::int from weft_auth.password_resets r
              where r.user_id = u.id and r.used_at is not null) as used
       from weft_auth.users u where u.id = $1`,
    [userId],
  );
  const row = result.rows[0];
  // The password is a fixture hash; anything else is reported as "other", never shown.
  return { ...row, password: FIXTURE_HASHES.includes(row?.password) ? row.password : "other" };
}

/** The password hashes the tests set: fixed labels a failing test may print. */
const FIXTURE_HASHES = ["the old hash", "the new hash", "hash one", "hash two", "h", "x"];

async function facts(userId: string): Promise<string[]> {
  const result = await admin.query<{ fact: string }>(
    `select outcome || ' ' || actor_kind || ':' || actor_name || ' ' || via || ' '
            || action_id || '@' || action_version as fact
       from weft.audit_facts where target_kind = 'user' and target_id = $1
      order by occurred_at, id`,
    [userId],
  );
  return result.rows.map(({ fact }) => fact);
}

/** Everything the database keeps about a person's resets, as one text. */
async function kept(userId: string): Promise<string> {
  const result = await admin.query<{ text: string }>(
    `select coalesce((select string_agg(row_to_json(r)::text, ' ') from weft_auth.password_resets r
                       where r.user_id = $1), '')
         || coalesce((select string_agg(row_to_json(f)::text, ' ') from weft.audit_facts f
                       where f.target_id = $1), '')
         || coalesce((select string_agg(row_to_json(c)::text, ' ') from weft.audit_content c
                       join weft.audit_facts f on f.company_id = c.company_id and f.id = c.fact_id
                      where f.target_id = $1), '')
         || coalesce((select string_agg(row_to_json(e)::text, ' ') from weft.external_effects e
                       where e.payload ->> 'to' = (select email from weft_auth.users where id = $1)), '')
         as text`,
    [userId],
  );
  return result.rows[0]?.text ?? "";
}

const hash = (value: string) => async () => value;

describe("a reset request", () => {
  it("does the same work for every address and reads no account: one fact on the company and one outbox row with the hash of the address", async () => {
    const giulia = await person();
    sequence++;
    const guest = `ospite.${sequence}@example.test`;
    await admin.query("insert into weft_auth.users (name, email) values ('Ospite', $1)", [guest]);
    const statements: string[][] = [];
    const before = await written();
    const original = pg.Client.prototype.query;
    for (const email of ["nobody@example.test", giulia.email, guest]) {
      const start = await written();
      const sent: string[] = [];
      // Every statement the request sends, by its text (never its values).
      const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const first = args[0];
        sent.push(typeof first === "string" ? first : String((first as { text?: unknown }).text));
        return (original as (...given: unknown[]) => unknown).apply(this, args);
      } as never);
      try {
        await ask(email, "en");
      } finally {
        spy.mockRestore();
      }
      const end = await written();
      expect(end.outbox - start.outbox, "outbox rows").toBe(1);
      expect(end.companyFacts - start.companyFacts, "facts").toBe(1);
      expect(end.links === start.links && end.mails === start.mails, "no link, no mail").toBe(true);
      statements.push(sent);
    }
    // The same statements, in the same order, for each address: none reads the accounts.
    const [first, ...rest] = statements.map((each) => each.join("\n"));
    expect(
      rest.every((each) => each === first),
      "same statements",
    ).toBe(true);
    expect(/weft_auth/.test(first ?? ""), "no statement names the accounts").toBe(false);
    const queued = await admin.query<{ kind: string; payload: Record<string, unknown> }>(
      "select kind, payload from weft.outbox order by created_at desc, id limit 3",
    );
    expect(
      queued.rows.every((row) => row.kind === PASSWORD_RESET_JOB),
      "job kind",
    ).toBe(true);
    expect(
      queued.rows.every(
        (row) => Object.keys(row.payload).sort().join(" ") === "email_hash link locale",
      ),
      "payload keys",
    ).toBe(true);
    const payloads = JSON.stringify(queued.rows);
    expect(/nobody|giulia|ospite/i.test(payloads), "no address in the queue").toBe(false);
    const requested = await admin.query<{ fact: string }>(
      `select outcome || ' ' || actor_kind || ':' || actor_name || ' ' || via || ' '
              || action_id || '@' || action_version || ' ' || target_kind as fact
         from weft.audit_facts where target_kind = 'company' and target_id = $1
        order by occurred_at desc, id limit 3`,
      [company],
    );
    expect(
      requested.rows.every(
        (row) =>
          row.fact === "succeeded system:sign_in web core.password_reset.requested@2 company",
      ),
      "one fact on the company for each",
    ).toBe(true);
    expect((await written()).outbox - before.outbox, "rows queued").toBe(3);
    // The worker then issues one link, for Giulia only.
    expect((await issueQueued()).join(" "), "jobs").toBe("succeeded succeeded succeeded");
    expect((await state(giulia.id)).open, "Giulia's open links").toBe(1);
    const others = await admin.query<{ n: number }>(
      `select count(*)::int as n from weft_auth.password_resets r
         join weft_auth.users u on u.id = r.user_id where u.email = $1`,
      [guest],
    );
    expect(others.rows[0]?.n, "links for an address without a password").toBe(0);
  });

  it("issues the link in the job: keeps only the hash, writes its mail as an effect, and leaves no token", async () => {
    const giulia = await person();
    await request(giulia);
    const token = await newestToken(giulia.id);
    expect(RESET_TOKEN.test(token), "token shape").toBe(true);
    expect(await state(giulia.id)).toMatchObject({ open: 1, used: 0, version: 1 });
    const effects = await admin.query<{ state: string; payload: Record<string, unknown> }>(
      "select state, payload from weft.external_effects where payload ->> 'to' = $1",
      [giulia.email],
    );
    expect(effects.rows.map((row) => row.state).join(" "), "mail states").toBe("pending");
    expect(Object.keys(effects.rows[0]?.payload ?? {}).sort()).toEqual([
      "kind",
      "link",
      "locale",
      "reset",
      "template",
      "to",
    ]);
    const text = await kept(giulia.id);
    expect(text.length > 0, "something kept").toBe(true);
    expect(text.includes(token), "token kept").toBe(false);
    expect(text.includes(token.slice(4)), "token body kept").toBe(false);
    expect(await isResetLinkUsable(runtime, links, token), "usable").toBe(true);
  });

  it("retires the older link: only the newest works", async () => {
    const giulia = await person();
    await request(giulia);
    const older = await newestToken(giulia.id);
    await request(giulia);
    const newer = await newestToken(giulia.id);
    expect(older === newer, "a new token").toBe(false);
    expect(await state(giulia.id)).toMatchObject({ open: 1 });
    expect(await isResetLinkUsable(runtime, links, older), "older usable").toBe(false);
    expect(
      await completePasswordReset(runtime, company, links, { token: older }, hash("x")),
    ).toEqual({
      ok: false,
      reason: "link",
    });
    expect(
      (await completePasswordReset(runtime, company, links, { token: newer }, hash("the new hash")))
        .ok,
      "newer works",
    ).toBe(true);
  });

  it("issues overlapping requests for one person one after the other: both succeed, one link stays open", async () => {
    const giulia = await person();
    await ask(giulia.email);
    await ask(giulia.email);
    // Two workers claim the two jobs; this test runs their handlers by hand.
    const one = await claim("worker-one");
    const two = await claim("worker-two");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = false;
    // The first issues its link and keeps its transaction open, holding Giulia's row.
    const first = withCompany(jobs, company, async (client) => {
      const issued = await issueRequestedReset(client, links, one);
      holding = true;
      await gate;
      return issued;
    });
    await waitUntil(async () => holding);
    const second = withCompany(jobs, company, (client) => issueRequestedReset(client, links, two));
    // The second waits for that row, then revokes the first link and issues its own.
    await waitUntil(someoneWaitsOnALock);
    release();
    const issued = await Promise.all([first, second]);
    expect(issued.join(" "), "both issued").toBe("true true");
    expect(await state(giulia.id)).toMatchObject({ open: 1 });
    const all = await admin.query<{ n: number }>(
      "select count(*)::int as n from weft_auth.password_resets where user_id = $1",
      [giulia.id],
    );
    expect(all.rows[0]?.n, "links issued").toBe(2);
    expect(
      (
        await completePasswordReset(
          runtime,
          company,
          links,
          { token: await newestToken(giulia.id) },
          hash("h"),
        )
      ).ok,
      "the newest works",
    ).toBe(true);
  });

  it("keeps nothing, not even the revocation of the older link, when its mail cannot be written, and fails the job with a fixed error", async () => {
    const giulia = await person();
    await request(giulia);
    const older = await newestToken(giulia.id);
    await ask(giulia.email);
    await admin.query(`
      create function pg_temp.no_mail() returns trigger language plpgsql as $$
      begin raise exception 'the effects are broken for %', new.payload; end $$`);
    await admin.query(
      "create trigger no_mail before insert on weft.external_effects for each row execute function pg_temp.no_mail()",
    );
    let ended: string[];
    try {
      ended = await issueQueued();
    } finally {
      await admin.query("drop trigger no_mail on weft.external_effects");
    }
    expect(ended.join(" "), "jobs").toBe("failed: the handler failed");
    expect(await state(giulia.id)).toMatchObject({ open: 1, used: 0 });
    expect(await isResetLinkUsable(runtime, links, older), "older still usable").toBe(true);
  });

  it("fails the same way for every address when the request cannot be queued", async () => {
    const giulia = await person();
    await admin.query(`
      create function pg_temp.no_outbox() returns trigger language plpgsql as $$
      begin raise exception 'the outbox is broken'; end $$`);
    await admin.query(
      "create trigger no_outbox before insert on weft.outbox for each row execute function pg_temp.no_outbox()",
    );
    const before = await written();
    const outcomes: string[] = [];
    try {
      for (const email of ["nobody@example.test", giulia.email]) {
        const error = await ask(email).then(
          () => undefined,
          (caught: unknown) => caught,
        );
        outcomes.push(
          error instanceof ActionFailedError ? `${error.name} ${error.recorded}` : "other",
        );
      }
    } finally {
      await admin.query("drop trigger no_outbox on weft.outbox");
    }
    expect(outcomes.join(", "), "outcomes").toBe(
      "ActionFailedError failed, ActionFailedError failed",
    );
    const after = await written();
    expect(
      after.outbox === before.outbox &&
        after.links === before.links &&
        after.mails === before.mails,
      "nothing written",
    ).toBe(true);
  });

  it("issues no link when the address moved to another account between the request and its job", async () => {
    const giulia = await person();
    const older = await person();
    await ask(giulia.email);
    // Before the job runs, Giulia's address goes to an account that existed before the request.
    const address = giulia.email;
    await admin.query("update weft_auth.users set email = $2 where id = $1", [
      giulia.id,
      `moved.${giulia.email}`,
    ]);
    await admin.query("update weft_auth.users set email = $2 where id = $1", [older.id, address]);
    expect((await issueQueued()).join(" "), "jobs").toBe("succeeded");
    expect((await state(older.id)).open, "links for the account that took the address").toBe(0);
    expect((await state(giulia.id)).open, "links for the account that left it").toBe(0);
    // A request made now, against the current account, issues its link.
    await ask(address);
    expect((await issueQueued()).join(" "), "jobs").toBe("succeeded");
    expect((await state(older.id)).open, "links after a new request").toBe(1);
  });

  it("issues no link when the address went to a new account between the request and its job", async () => {
    const giulia = await person();
    await ask(giulia.email);
    await admin.query("delete from weft_auth.users where id = $1", [giulia.id]);
    const again = await admin.query<{ id: string }>(
      "insert into weft_auth.users (name, email) values ('Giulia', $1) returning id",
      [giulia.email],
    );
    const replacement = again.rows[0]?.id as string;
    await admin.query(
      `insert into weft_auth.accounts (user_id, account_id, provider_id, password)
       values ($1, $2, 'credential', 'the old hash')`,
      [replacement, replacement],
    );
    expect((await issueQueued()).join(" "), "jobs").toBe("succeeded");
    expect((await state(replacement)).open, "links for the new account").toBe(0);
  });

  it("issues no link when the credentials changed between the request and its job, and keeps that time out of reach of a statement", async () => {
    const giulia = await person();
    await ask(giulia.email);
    await admin.query(
      "update weft_auth.users set credential_version = credential_version + 1 where id = $1",
      [giulia.id],
    );
    expect((await issueQueued()).join(" "), "jobs").toBe("succeeded");
    expect((await state(giulia.id)).open, "links").toBe(0);
    // Only the trigger sets the time: a statement cannot move it back.
    await admin.query(
      "update weft_auth.users set credentials_since = now() - interval '1 day' where id = $1",
      [giulia.id],
    );
    const since = await admin.query<{ recent: boolean }>(
      "select credentials_since > now() - interval '1 hour' as recent from weft_auth.users where id = $1",
      [giulia.id],
    );
    expect(since.rows[0]?.recent, "the time stayed").toBe(true);
  });

  it("issues no link for a request that waited longer than the age limit", async () => {
    const giulia = await person();
    await ask(giulia.email);
    await admin.query(
      `update weft.outbox set created_at = now() - make_interval(mins => $1 + 1)
        where dispatched_at is null and kind = $2`,
      [RESET_REQUEST_MAX_AGE_MINUTES, PASSWORD_RESET_JOB],
    );
    // The person and the password were there a day before the request, so only its age stops it.
    await sinceYesterday(giulia);
    expect((await issueQueued()).join(" "), "jobs").toBe("succeeded");
    expect((await state(giulia.id)).open, "links").toBe(0);
  });

  it("issues no link for a request that passes the age limit while it waits for the person's row", async () => {
    const giulia = await person();
    await ask(giulia.email);
    // Three seconds short of the age limit, with the person and the password a day old.
    const queued = await admin.query<{ id: string }>(
      `update weft.outbox
          set created_at = clock_timestamp() - make_interval(mins => $1) + interval '3 seconds'
        where dispatched_at is null and kind = $2
       returning id`,
      [RESET_REQUEST_MAX_AGE_MINUTES, PASSWORD_RESET_JOB],
    );
    await sinceYesterday(giulia);
    const job = await claim("worker-one");
    // Another transaction holds Giulia's row until the request is past the limit.
    const holder = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query("select id from weft_auth.users where id = $1 for update", [giulia.id]);
      const issued = withCompany(jobs, company, (client) =>
        issueRequestedReset(client, links, job),
      );
      issued.catch(() => {});
      await waitUntil(someoneWaitsOnALock);
      await waitUntil(async () => {
        const aged = await admin.query<{ aged: boolean }>(
          `select created_at < clock_timestamp() - make_interval(mins => $1) as aged
             from weft.outbox where id = $2`,
          [RESET_REQUEST_MAX_AGE_MINUTES, queued.rows[0]?.id],
        );
        return aged.rows[0]?.aged === true;
      });
      await holder.query("commit");
      expect(await issued, "issued").toBe(false);
    } finally {
      await holder.end();
    }
    expect((await state(giulia.id)).open, "links").toBe(0);
  });

  it("lets the worker issue a link only for the reset job its claim holds, with the request read from the job", async () => {
    const giulia = await person();
    await ask(giulia.email);
    const held = await claim("worker-one");
    const attempt = async (job: Pick<ClaimedJob, "id" | "owner" | "attempt" | "payload">) =>
      withCompany(jobs, company, (client) => issueRequestedReset(client, links, job)).then(
        () => "issued",
        (caught: unknown) => String((caught as { code?: unknown }).code),
      );
    expect(await attempt({ ...held, owner: "worker-two" }), "another owner").toBe("42501");
    expect(await attempt({ ...held, attempt: held.attempt + 1 }), "another attempt").toBe("42501");
    const ping = await withCompany(runtime, company, async (client) => {
      const queued = await client.query<{ id: string }>(
        "select weft.append_outbox('core.ping', '{}'::jsonb) as id",
      );
      return queued.rows[0]?.id as string;
    });
    expect(typeof ping === "string", "a ping queued").toBe(true);
    const other = await claim("worker-three");
    expect(other.kind, "the claimed kind").toBe("core.ping");
    expect(await attempt({ ...other, payload: held.payload }), "a job of another kind").toBe(
      "42501",
    );
    expect((await state(giulia.id)).open, "links").toBe(0);
    expect(await attempt(held), "the claim that holds it").toBe("issued");
    expect((await state(giulia.id)).open, "links").toBe(1);
  });
});

/** Whether a statement of this database waits on a lock. */
async function someoneWaitsOnALock(): Promise<boolean> {
  const waiting = await admin.query<{ n: number }>(
    `select count(*)::int as n from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`,
  );
  return (waiting.rows[0]?.n ?? 0) > 0;
}

/** Dates the person's row, address and password to a day ago. */
async function sinceYesterday(who: Person): Promise<void> {
  await admin.query("alter table weft_auth.users disable trigger users_credentials_since");
  try {
    await admin.query(
      "update weft_auth.users set credentials_since = now() - interval '1 day' where id = $1",
      [who.id],
    );
  } finally {
    await admin.query("alter table weft_auth.users enable trigger users_credentials_since");
  }
  await admin.query(
    "update weft_auth.accounts set created_at = now() - interval '1 day' where user_id = $1",
    [who.id],
  );
}

/** Waits, up to five seconds, until `done` resolves true. */
async function waitUntil(done: () => Promise<boolean>): Promise<void> {
  const until = Date.now() + 5_000;
  while (!(await done())) {
    if (Date.now() > until) throw new Error("the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("a reset link", () => {
  it("sets the new password once, raises the credential version, closes every session and leaves a fact with no token", async () => {
    const giulia = await person();
    await session(giulia.id);
    await session(giulia.id);
    await request(giulia);
    const token = await newestToken(giulia.id);
    let hashed = 0;
    const result = await completePasswordReset(runtime, company, links, { token }, async () => {
      hashed++;
      return "the new hash";
    });
    expect(result.ok && result.userId === giulia.id, "reset for Giulia").toBe(true);
    expect(hashed).toBe(1);
    expect(await state(giulia.id)).toEqual({
      version: 2,
      password: "the new hash",
      sessions: 0,
      open: 0,
      used: 1,
    });
    // The request left its fact on the company; the reset leaves one on Giulia.
    expect(await facts(giulia.id)).toEqual([
      "succeeded system:sign_in web core.password_reset.completed@1",
    ]);
    const text = await kept(giulia.id);
    expect(text.includes(token), "token kept").toBe(false);
    expect(text.includes("the new hash"), "password hash kept").toBe(false);
    // Used once: the second time it is refused before the password is hashed.
    expect(
      await completePasswordReset(runtime, company, links, { token }, async () => {
        hashed++;
        return "another hash";
      }),
    ).toEqual({ ok: false, reason: "link" });
    expect(hashed).toBe(1);
    expect(await state(giulia.id)).toMatchObject({ password: "the new hash", version: 2 });
  });

  it("works once when used twice at once, from two pools", async () => {
    const giulia = await person();
    await request(giulia);
    const token = await newestToken(giulia.id);
    const results = await Promise.all([
      completePasswordReset(runtime, company, links, { token }, hash("hash one")),
      completePasswordReset(other, company, links, { token }, hash("hash two")),
    ]);
    expect(results.filter((each) => each.ok)).toHaveLength(1);
    expect(results.filter((each) => !each.ok)).toEqual([{ ok: false, reason: "link" }]);
    const after = await state(giulia.id);
    expect(after).toMatchObject({ version: 2, used: 1, open: 0 });
    expect(["hash one", "hash two"].includes(after.password)).toBe(true);
    const outcomes = (await facts(giulia.id)).filter((fact) => fact.includes("completed"));
    expect(outcomes.filter((fact) => fact.startsWith("succeeded"))).toHaveLength(1);
  });

  it("stops working once it has expired", async () => {
    const giulia = await person();
    await request(giulia);
    const token = await newestToken(giulia.id);
    await admin.query(
      `update weft_auth.password_resets
          set created_at = now() - interval '2 hours', expires_at = now() - interval '1 second'
        where user_id = $1`,
      [giulia.id],
    );
    expect(await isResetLinkUsable(runtime, links, token)).toBe(false);
    expect(await completePasswordReset(runtime, company, links, { token }, hash("x"))).toEqual({
      ok: false,
      reason: "link",
    });
    expect(await state(giulia.id)).toMatchObject({ version: 1, password: "the old hash" });
  });

  it("refuses a token that is malformed, unknown or derived under another secret, without hashing", async () => {
    const giulia = await person();
    await request(giulia);
    const token = await newestToken(giulia.id);
    const id = (
      await admin.query<{ id: string }>(
        "select id from weft_auth.password_resets where user_id = $1",
        [giulia.id],
      )
    ).rows[0]?.id as string;
    const foreign = resetToken(resetLinkKey(randomBytes(32).toString("base64url")), id);
    const hashPassword = vi.fn(hash("x"));
    for (const typed of [undefined, "", token.slice(0, -1), foreign, `wpr_${"A".repeat(43)}`]) {
      expect(
        await completePasswordReset(runtime, company, links, { token: typed }, hashPassword),
      ).toEqual({ ok: false, reason: "link" });
    }
    expect(hashPassword).not.toHaveBeenCalled();
    expect(await isResetLinkUsable(runtime, links, token)).toBe(true);
  });

  it("keeps nothing when it fails halfway, and works afterwards", async () => {
    const giulia = await person();
    await session(giulia.id);
    await request(giulia);
    const token = await newestToken(giulia.id);
    await admin.query(`
      create function pg_temp.no_password() returns trigger language plpgsql as $$
      begin raise exception 'the disk is full'; end $$`);
    await admin.query(
      "create trigger no_password before update on weft_auth.accounts for each row execute function pg_temp.no_password()",
    );
    try {
      await expect(
        completePasswordReset(runtime, company, links, { token }, hash("the new hash")),
      ).rejects.toBeInstanceOf(ActionFailedError);
    } finally {
      await admin.query("drop trigger no_password on weft_auth.accounts");
    }
    expect(await state(giulia.id)).toEqual({
      version: 1,
      password: "the old hash",
      sessions: 1,
      open: 1,
      used: 0,
    });
    expect(await isResetLinkUsable(runtime, links, token)).toBe(true);
    expect(await facts(giulia.id)).toEqual([
      "failed system:sign_in web core.password_reset.completed@1",
    ]);
    expect((await completePasswordReset(runtime, company, links, { token }, hash("h"))).ok).toBe(
      true,
    );
  });

  it("refuses a token whose hash was written without the key, or that belongs to another link", async () => {
    const giulia = await person();
    // A hash written by someone without the key: of a token they chose.
    const chosen = `wpr_${randomBytes(32).toString("base64url")}`;
    await admin.query(
      `insert into weft_auth.password_resets (id, user_id, token_hash, credential_version, expires_at)
       values ($1, $2, $3, 1, now() + interval '30 minutes')`,
      [randomUUID(), giulia.id, hashResetToken(chosen)],
    );
    const hashPassword = vi.fn(hash("x"));
    expect(await isResetLinkUsable(runtime, links, chosen), "chosen token usable").toBe(false);
    const refused = await completePasswordReset(
      runtime,
      company,
      links,
      { token: chosen },
      hashPassword,
    );
    expect(refused.ok, "chosen token accepted").toBe(false);
    // The hash of a real token, but stored on another link's row.
    const other = await person();
    const borrowed = resetToken(links, randomUUID());
    await admin.query(
      `insert into weft_auth.password_resets (id, user_id, token_hash, credential_version, expires_at)
       values ($1, $2, $3, 1, now() + interval '30 minutes')`,
      [randomUUID(), other.id, hashResetToken(borrowed)],
    );
    const elsewhere = await completePasswordReset(
      runtime,
      company,
      links,
      { token: borrowed },
      hashPassword,
    );
    expect(elsewhere.ok, "token of another link accepted").toBe(false);
    expect(hashPassword).not.toHaveBeenCalled();
    expect(await state(giulia.id)).toMatchObject({ version: 1, password: "the old hash" });
    expect(await state(other.id)).toMatchObject({ version: 1, password: "the old hash" });
  });

  it("stops working when the person's address changes after it was issued", async () => {
    const giulia = await person();
    await request(giulia);
    const token = await newestToken(giulia.id);
    await admin.query("update weft_auth.users set email = $2 where id = $1", [
      giulia.id,
      `new.${giulia.email}`,
    ]);
    const hashPassword = vi.fn(hash("x"));
    expect(await isResetLinkUsable(runtime, links, token), "usable").toBe(false);
    const result = await completePasswordReset(runtime, company, links, { token }, hashPassword);
    expect(result.ok, "accepted").toBe(false);
    expect(hashPassword).not.toHaveBeenCalled();
    expect(await state(giulia.id)).toMatchObject({ version: 1, password: "the old hash" });
  });

  it("stops working when the address changes after it was found, in the millisecond it was issued", async () => {
    const giulia = await person();
    await request(giulia);
    // The link was issued 100 microseconds into a millisecond.
    await admin.query(
      `update weft_auth.password_resets
          set created_at = date_trunc('milliseconds', created_at) + interval '1100 microseconds'
        where user_id = $1`,
      [giulia.id],
    );
    const token = await newestToken(giulia.id);
    // Between the lookup of the link and its spending, the address changes,
    // 500 microseconds after the link was issued: in the same millisecond.
    const hashPassword = vi.fn(async () => {
      await admin.query("alter table weft_auth.users disable trigger users_credentials_since");
      try {
        await admin.query(
          `update weft_auth.users u
              set email = $2,
                  credentials_since = (select date_trunc('milliseconds', r.created_at)
                                              + interval '600 microseconds'
                                         from weft_auth.password_resets r where r.user_id = u.id)
            where u.id = $1`,
          [giulia.id, `new.${giulia.email}`],
        );
      } finally {
        await admin.query("alter table weft_auth.users enable trigger users_credentials_since");
      }
      return "the new hash";
    });
    const result = await completePasswordReset(runtime, company, links, { token }, hashPassword);
    expect(hashPassword, "the link was found").toHaveBeenCalledTimes(1);
    expect(result.ok, "accepted").toBe(false);
    expect(await state(giulia.id)).toMatchObject({
      version: 1,
      password: "the old hash",
      used: 0,
    });
  });

  it("stops working when the sign-in secret changes", async () => {
    const giulia = await person();
    await request(giulia);
    const token = await newestToken(giulia.id);
    const rotated = resetLinkKey(randomBytes(32).toString("base64url"));
    const hashPassword = vi.fn(hash("x"));
    expect(await isResetLinkUsable(runtime, rotated, token), "usable under the new key").toBe(
      false,
    );
    const result = await completePasswordReset(runtime, company, rotated, { token }, hashPassword);
    expect(result.ok, "accepted under the new key").toBe(false);
    expect(hashPassword).not.toHaveBeenCalled();
    expect(await isResetLinkUsable(runtime, links, token), "usable under its own key").toBe(true);
  });
});

describe("the credential version", () => {
  it("refuses a session issued under an older version, so a sign-in that read it before a reset gets none", async () => {
    const giulia = await person();
    // Sign-in reads the version before it checks the password.
    const read = await credentialVersionOf(runtime, giulia.email.toUpperCase());
    expect(read?.userId === giulia.id && read.credentialVersion === 1, "version 1 read").toBe(true);
    await request(giulia);
    const token = await newestToken(giulia.id);
    expect((await completePasswordReset(runtime, company, links, { token }, hash("h"))).ok).toBe(
      true,
    );
    // The session the old password would have opened.
    await expect(session(giulia.id, read?.credentialVersion)).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      runtime.query(
        `insert into weft_auth.sessions (user_id, token, expires_at)
         values ($1, $2, now() + interval '1 day')`,
        [giulia.id, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    const fresh = await session(giulia.id);
    expect(typeof fresh === "string", "a session under the new version").toBe(true);
    await expect(
      admin.query("update weft_auth.sessions set credential_version = 3 where id = $1", [fresh]),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("lets a reset wait for a session opened under the old version, then close it", async () => {
    const giulia = await person();
    await request(giulia);
    const token = await newestToken(giulia.id);
    const signIn = await runtime.connect();
    try {
      await signIn.query("begin");
      await signIn.query(
        `insert into weft_auth.sessions (user_id, token, expires_at, credential_version)
         values ($1, $2, now() + interval '1 day', 1)`,
        [giulia.id, randomUUID()],
      );
      const reset = completePasswordReset(other, company, links, { token }, hash("h"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await signIn.query("commit");
      expect((await reset).ok).toBe(true);
    } finally {
      signIn.release();
    }
    expect(await state(giulia.id)).toMatchObject({ version: 2, sessions: 0 });
  });

  it("is not read for an address without a password", async () => {
    sequence++;
    const email = `nopassword.${sequence}@example.test`;
    await admin.query("insert into weft_auth.users (name, email) values ('Ospite', $1)", [email]);
    expect((await credentialVersionOf(runtime, email)) === undefined, "nothing read").toBe(true);
  });
});

describe("the mail of a reset", () => {
  let stub: SmtpStub;

  beforeAll(async () => {
    stub = await startSmtpStub();
  });
  afterAll(async () => {
    await stub.stop();
  });

  function settings(allowList: string[]): MailSettings {
    return {
      host: stub.host,
      port: stub.port,
      user: stub.user,
      password: stub.password,
      from: "noreply@example.test",
      allowList,
      security: "local",
    };
  }

  it("is sent by the worker through the local stub, with a link that works, and the token on no console", async () => {
    const giulia = await person();
    await request(giulia, "it");
    const printed: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        printed.push(args.map(String).join(" "));
      });
    }
    const setup = mailSetup(settings([giulia.email]), AUTH_SECRET);
    expect(await deliverPendingEffects(jobs, company, setup.deliver)).toBeGreaterThanOrEqual(1);
    const mail = stub.received.find((each) => each.to.includes(giulia.email));
    expect(mail === undefined, "mail received").toBe(false);
    const text = mail ? mailText(mail) : "";
    expect(/Cambia|cambiare/.test(text), "mail in Italian").toBe(true);
    const link = /http:\/\/localhost:3000\/reset-password#token=(wpr_[A-Za-z0-9_-]{43})/.exec(text);
    expect(link === null, "mail carries a link").toBe(false);
    const token = link?.[1] as string;
    const sent = await admin.query<{ state: string }>(
      "select state from weft.external_effects where payload ->> 'to' = $1",
      [giulia.email],
    );
    expect(sent.rows.map((row) => row.state)).toEqual(["sent"]);
    expect((await completePasswordReset(runtime, company, links, { token }, hash("h"))).ok).toBe(
      true,
    );
    expect(
      printed.some((line) => line.includes(token)),
      "token printed",
    ).toBe(false);
    expect((await kept(giulia.id)).includes(token), "token kept").toBe(false);
  });

  it("is refused by the driver, and marked failed, for an address off the allow-list", async () => {
    const giulia = await person();
    await request(giulia, "en");
    const before = stub.connections();
    const setup = mailSetup(
      settings([`Giulia.${giulia.email}`, `${giulia.email} `.trim().toUpperCase()]),
      AUTH_SECRET,
    );
    await deliverPendingEffects(jobs, company, setup.deliver);
    expect(stub.connections()).toBe(before);
    const failed = await admin.query<{ state: string }>(
      "select state from weft.external_effects where payload ->> 'to' = $1",
      [giulia.email],
    );
    expect(failed.rows.map((row) => row.state)).toEqual(["failed"]);
  });
});

describe("the worker", () => {
  it("does not start without a mail setting, names it and prints no value", async () => {
    const values = {
      WEFT_JOBS_DATABASE_URL: database.urlFor(JOBS_ROLE),
      WEFT_COMPANY_ID: company,
      WEFT_SMTP_HOST: "smtp.example.test",
      WEFT_SMTP_PORT: "587",
      WEFT_SMTP_USER: `user-${randomBytes(6).toString("hex")}`,
      WEFT_SMTP_FROM: "noreply@example.test",
      WEFT_MAIL_ALLOWLIST: "giulia@example.test",
      WEFT_AUTH_SECRET: randomBytes(32).toString("base64url"),
    };
    const env: NodeJS.ProcessEnv = { ...process.env, ...values };
    delete env.WEFT_SMTP_PASSWORD;
    const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, "work", "--once"], { env });
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        output += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    });
    expect(result.code).toBe(1);
    expect(
      /mail is not configured: WEFT_SMTP_PASSWORD is not set/.test(result.output),
      "names the missing setting",
    ).toBe(true);
    for (const [name, value] of Object.entries(values)) {
      expect(result.output.includes(value), name).toBe(false);
    }
  });
});
