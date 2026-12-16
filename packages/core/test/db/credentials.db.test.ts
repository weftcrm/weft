// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import { createActionRegistry } from "../../src/audit.ts";
import { proveCredential } from "../../src/credentials.ts";
import { loadFixture } from "../../src/fixture.ts";
import { functionClass, INTENDED_GRANTS } from "../../src/grants.ts";
import {
  ActionDeniedError,
  ASSISTANT_ROLE,
  addContactNote,
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  createPool,
  createSite,
  deactivatePerson,
  editContactStatus,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  ROLES,
  RUNTIME_ROLE,
  readBundles,
  readContactFiles,
  readContactStatuses,
  readContacts,
  readRecordHistory,
  resetSecondFactor,
  setPersonRoles,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import {
  createTestDatabase,
  openFullSession,
  openPasswordSession,
  type TestDatabase,
} from "../../src/testing.ts";
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  sealTotpSecret,
  twoFactorKeys,
  useRecoveryCode,
  verifyTotpCode,
} from "../../src/two-factor.ts";

let db: TestDatabase;
let f: Awaited<ReturnType<typeof assistantFixture>>;
let jobs: pg.Pool;
beforeAll(async () => {
  db = await createTestDatabase();
  f = await assistantFixture(db);
  jobs = db.pool(JOBS_ROLE);
});
afterAll(async () => {
  await db.drop();
});

const denied = { code: "42501" };
const note = "core.contact.note_added";
const issue = (level: "read" | "write" = "write", kind: "key" | "access" = "access") =>
  fixtureCredential(f.admin, f.company, f.web.id, level, kind);
async function open(actor = f.actor, seconds = 60, via = "mcp") {
  const id = randomUUID();
  await withCompany(f.assistant, f.company, async (client) => {
    await proveCredential(client, actor.credential);
    await client.query("select weft.open_person_attempt($1,$2,$3,1,'contact',$4,'fixture',$5)", [
      id,
      via,
      note,
      f.contact,
      seconds,
    ]);
  });
  return id;
}
async function effect(client: pg.ClientBase, id: string) {
  await client.query("select weft.touch_person_attempt($1,60)", [id]);
  await client.query("select weft.contact_add_note($1,$2,'test')", [id, f.contact]);
  await client.query("select weft.finish_person_call($1,null)", [id]);
}
const fail = (id: string) =>
  withCompany(
    f.assistant,
    f.company,
    async (client) =>
      (await client.query("select weft.fail_person_call($1,'fixture') as outcome", [id])).rows[0]
        .outcome,
  );
const cleanup = () =>
  withCompany(jobs, f.company, (client) => client.query("select weft.sweep_assistants()"));
const check = (actor = f.actor) =>
  withCompany(f.assistant, f.company, (client) => proveCredential(client, actor.credential));

it("matches every executable pg_proc signature to the role manifest", async () => {
  const actual = await f.admin.query<{ role: string; signature: string }>(
    `
 select r.rolname as role,'function '||n.nspname||'.'||p.proname||'('||pg_get_function_identity_arguments(p.oid)||'): EXECUTE' as signature
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace cross join pg_roles r
 where n.nspname like 'weft%' and r.rolname=any($1) and has_function_privilege(r.oid,p.oid,'execute')`,
    [ROLES],
  );
  for (const role of ROLES) {
    const signatures = actual.rows.filter((row) => row.role === role).map((row) => row.signature);
    if (role === MIGRATOR_ROLE) {
      expect(signatures.length).toBe(
        Number(
          (
            await f.admin.query(
              "select count(*) from pg_proc where pronamespace in (select oid from pg_namespace where nspname like 'weft%')",
            )
          ).rows[0].count,
        ),
      );
      continue;
    }
    expect(signatures.sort(), role).toEqual(
      INTENDED_GRANTS[role]?.filter((s) => s.startsWith("function ")).sort(),
    );
    if (role === ASSISTANT_ROLE)
      for (const signature of signatures)
        expect(functionClass(signature)).toMatch(/^assistant-(read|write)$/);
  }
  const pool = createPool(db.urlFor(ASSISTANT_ROLE), { role: ASSISTANT_ROLE });
  try {
    expect(
      (
        await pool.query(
          "select current_setting('statement_timeout') as statement,current_setting('lock_timeout') as lock,current_setting('idle_in_transaction_session_timeout') as idle",
        )
      ).rows[0],
    ).toEqual({ statement: "5s", lock: "2s", idle: "10s" });
  } finally {
    await pool.end();
  }
});

it("uses the bound identity for the directory, team, file metadata, actions and history", async () => {
  const { admin, company, contact, web, actor, business, assistant, connection } = f;
  await admin.query(
    `insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by,published_at)
 values ($1,$2,sha256('demo'),1,'application/pdf','sample.pdf',$3,now())`,
    [company, contact, web.id],
  );
  for (const [pool, who] of [
    [business, web],
    [assistant, actor],
  ] as const) {
    expect((await readContacts(pool, company, who)).map((row) => row.id)).toContain(contact);
    expect((await readBundles(pool, company, who)).length).toBeGreaterThan(0);
    expect(await readContactFiles(pool, company, who, contact)).toHaveLength(1);
    await addContactNote(pool, company, who, contact, "fixture");
  }
  for (const table of ["audit_facts", "action_attempts", "team_effects"]) {
    const rows = await admin.query(
      `select actor_name,via,credential,connection,confirmation from weft.${table} where action_id=$1 order by via`,
      [note],
    );
    expect(rows.rows).toEqual([
      { actor_name: web.id, via: "mcp", credential: "assistant", connection, confirmation: null },
      { actor_name: web.id, via: "web", credential: "web", connection: null, confirmation: null },
    ]);
  }
  const history = await readRecordHistory(business, company, web, "contact", contact);
  expect(history?.rows.map((r) => r.actorName)).toContain("Assistant of Demo Owner (Demo)");
  const read = await issue("read");
  expect(await readContacts(assistant, company, read.actor)).toHaveLength(1);
  await expect(
    addContactNote(assistant, company, read.actor, contact, "no"),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  await expect(open(actor, 60, "web")).rejects.toMatchObject(denied);
});

it("proves the same credential again on a follow and attributes both facts", async () => {
  const registry = createActionRegistry([
    {
      id: note,
      version: 1,
      target: "contact",
      allow: { system: [], grant: { resource: "contact", operation: "update", fields: ["notes"] } },
      undo: { kind: "none", reason: "Fixture notes remain attached." },
      statements: { add: "select weft.contact_add_note($1,$2,$3)" },
      async run(data, call) {
        await data.run("add", [call.callId, call.target.id, "follow"]);
        return call.input === "root"
          ? { follow: [{ action: `${note}@1`, target: call.target }] }
          : {};
      },
    },
  ]);
  const { admin, company, contact, web, actor, business, assistant, connection } = f;
  for (const [pool, who] of [
    [business, web],
    [assistant, actor],
  ] as const) {
    const channel = who === actor ? "mcp" : "web";
    const count = async () =>
      Number(
        (
          await admin.query(
            "select count(*) from weft.audit_facts where action_id=$1 and via=$2 and connection is not distinct from $3",
            [note, channel, who === actor ? connection : null],
          )
        ).rows[0].count,
      );
    const before = await count();
    await registry.perform(pool, {
      companyId: company,
      actor: who,
      via: "web",
      action: `${note}@1`,
      target: { kind: "contact", id: contact },
      input: "root",
    });
    expect(await count()).toBe(before + 2);
  }
});

it("rejects swapped pools, repeated proofs with different credentials and wrong tenants", async () => {
  const { company, business, assistant, web, actor } = f;
  const other = await issue();
  for (const [pool, who] of [
    [business, actor],
    [assistant, web],
  ] as const) {
    await expect(readBundles(pool, company, who)).rejects.toMatchObject(denied);
    await expect(addContactNote(pool, company, who, f.contact, "no")).rejects.toBeInstanceOf(
      ActionDeniedError,
    );
  }
  await expect(
    withCompany(assistant, randomUUID(), (client) => proveCredential(client, actor.credential)),
  ).rejects.toMatchObject(denied);
  const session = await openFullSession(db, web.id);
  for (const [pool, who, another] of [
    [business, web, { kind: "web", session }],
    [assistant, actor, other.actor.credential],
  ] as const) {
    await expect(
      withCompany(pool, company, async (client) => {
        for (let i = 0; i < 2; i++)
          expect(await proveCredential(client, who.credential)).toBe(web.id);
        await proveCredential(client, another);
      }),
    ).rejects.toMatchObject(denied);
  }
  await expect(
    withCompany(business, company, (client) =>
      proveCredential(client, { kind: "confirmed", session, confirmation: randomUUID() }),
    ),
  ).rejects.toMatchObject(denied);
  const call = await open();
  for (const [pool, who] of [
    [business, web],
    [assistant, other.actor],
  ] as const) {
    await expect(
      withCompany(pool, company, async (client) => {
        await proveCredential(client, who.credential);
        await effect(client, call);
      }),
    ).rejects.toMatchObject(denied);
  }
  expect(await fail(call)).toBe("failed");
});

it("rejects foreign tenant connections and confirmations on attempts, receipts and facts", async () => {
  const { admin, connection } = f;
  await admin.query("begin");
  try {
    // Open a second tenant only inside this rolled-back fixture.
    await admin.query("drop index weft.companies_one_company");
    const other = randomUUID();
    await admin.query("insert into weft.companies(id,name) values ($1,'Other')", [other]);
    const foreign = await fixtureCredential(admin, other, f.web.id);
    const confirmation = randomUUID();
    await admin.query(
      "insert into weft.assistant_confirmations(company_id,id,connection,state) values ($1,$2,$3,'pending')",
      [other, confirmation, foreign.connection],
    );
    for (const table of ["action_attempts", "team_effects", "audit_facts"]) {
      for (const [column, id] of [
        ["connection", foreign.connection],
        ["confirmation", confirmation],
      ]) {
        await admin.query("savepoint boundary");
        await expect(
          admin.query(`update weft.${table} set ${column}=$1 where connection=$2`, [
            id,
            connection,
          ]),
        ).rejects.toMatchObject({ code: "23503" });
        await admin.query("rollback to boundary");
      }
    }
  } finally {
    await admin.query("rollback");
  }
});

it("keeps web and system attribution when upgrading a populated database", async () => {
  const old = await createTestDatabase({ migrate: false });
  try {
    const migrator = await old.connect(MIGRATOR_ROLE);
    const migrations = await loadShippedMigrations();
    await migrate(migrator, migrations, 52);
    const company = randomUUID();
    const runtime = old.pool(RUNTIME_ROLE);
    await loadFixture(runtime, company);
    const code = await issueInstallCode(runtime, company);
    const id = await createOwner(
      runtime,
      company,
      { code, name: "Demo", email: "legacy@example.test" },
      async () => "fixture",
    );
    await createSite(
      old.pool(BUSINESS_ROLE),
      company,
      { kind: "user", id, credential: { kind: "web", session: await openFullSession(old, id) } },
      "Demo",
    );
    await migrate(migrator, migrations);
    const admin = await old.connect("admin");
    for (const table of ["audit_facts", "action_attempts", "team_effects"]) {
      const rows = await admin.query(
        `select credential,connection,confirmation from weft.${table} where actor_kind='user'`,
      );
      expect(rows.rows).toEqual([{ credential: "web", connection: null, confirmation: null }]);
    }
    expect(
      (
        await admin.query(
          "select credential from weft.audit_facts where action_id='core.system.installed'",
        )
      ).rows,
    ).toEqual([{ credential: null }]);
  } finally {
    await old.drop();
  }
});

it("closes failed and expired calls without a credential and accepts a lost commit reply once", async () => {
  const { actor, connection } = await issue();
  const lost = await open(actor);
  await withCompany(f.assistant, f.company, async (client) => {
    await proveCredential(client, actor.credential);
    await effect(client, lost);
  });
  const interrupted = await open(actor);
  const expired = await open(actor, 0);
  await withCompany(db.pool(MIGRATOR_ROLE), f.company, (client) =>
    client.query("select weft.revoke_assistant($1)", [connection]),
  );
  await expect(check(actor)).rejects.toMatchObject(denied);
  expect(await fail(interrupted)).toBe("failed");
  expect(await fail(lost)).toBe("succeeded");
  await withCompany(jobs, f.company, (client) =>
    client.query("select weft.reconcile_expired_attempts()"),
  );
  for (const id of [expired, interrupted, lost]) {
    const facts = await f.admin.query(
      `select a.state,f.credential,f.via,f.connection,f.outcome from weft.audit_facts f join weft.action_attempts a using(id) where f.id=$1`,
      [id],
    );
    expect(facts.rows).toEqual([
      {
        state: "reconciled",
        credential: "assistant",
        via: "mcp",
        connection,
        outcome: id === lost ? "succeeded" : "failed",
      },
    ]);
  }
});

it("checks the token kind, audience, deadlines and hourly usage independently", async () => {
  const { connection, actor, token } = await issue();
  await withCompany(f.assistant, f.company, async (c) => {
    await c.query("set transaction read only");
    expect((await c.query("select weft.prove_assistant($1) as id", [token])).rows[0].id).toBe(
      f.web.id,
    );
  });
  const uses = async () =>
    (
      await f.admin.query("select day from weft.assistant_connection_use where connection=$1", [
        connection,
      ])
    ).rows;
  expect(await uses()).toEqual([]);
  const record = () =>
    withCompany(f.assistant, f.company, async (c) => {
      await proveCredential(c, actor.credential);
      await c.query("select weft.record_assistant_use($1)", [connection]);
    });
  await record();
  const once = await uses();
  expect(once).toHaveLength(1);
  await record();
  expect(await uses()).toEqual(once);
  await f.admin.query(
    "update weft.assistant_connections set consented_at=now()-interval '31 days' where id=$1",
    [connection],
  );
  expect(await check(actor)).toBe(f.web.id);
  await f.admin.query(
    "update weft.assistant_connection_use set day=now()-interval '31 days' where connection=$1",
    [connection],
  );
  await expect(check(actor)).rejects.toMatchObject(denied);
  for (const change of [
    "kind='key',expires_at=now()+interval '1 hour'",
    "consented_at=now()-interval '91 days'",
    "expires_at=now()",
    "audience='other'",
  ]) {
    const item = await issue();
    if (change.startsWith("audience") || change.startsWith("expires"))
      await f.admin.query(`update weft.assistant_tokens set ${change} where connection=$1`, [
        item.connection,
      ]);
    else
      await f.admin.query(`update weft.assistant_connections set ${change} where id=$1`, [
        item.connection,
      ]);
    await expect(check(item.actor)).rejects.toMatchObject(denied);
  }
});

it("denies every excluded action in admission and at the writer under either delegation class", async () => {
  const { admin, company, contact, connection, web } = f;
  const actions = await admin.query(
    `select action_id,action_version,target_kind,assistant from weft_meta.actions where grant_operation is not null and assistant<>'exposed'`,
  );
  expect(actions.rows.length).toBeGreaterThan(40);
  for (const confirmed of [false, true]) {
    // Build impossible states with fixture privileges, then run each check as the actual login role.
    const role = confirmed ? BUSINESS_ROLE : ASSISTANT_ROLE;
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      await admin.query(
        `grant execute on function weft.team_effect(uuid,text,text,uuid) to ${role}`,
      );
      const confirmation = confirmed ? randomUUID() : null;
      if (confirmed) {
        await admin.query(
          `insert into weft.assistant_confirmations(company_id,id,connection,decided_session,state)
       select $1,$2,$3,id,'approved' from weft_auth.sessions where token=$4`,
          [company, confirmation, connection, web.credential.session],
        );
        await admin.query(
          `insert into weft.session_proofs(company_id,xact,person,credential,connection,confirmation,session_id)
       select $1,pg_current_xact_id(),$2,'assistant_confirmed',$3,$4,decided_session from weft.assistant_confirmations where id=$4`,
          [company, web.id, connection, confirmation],
        );
      } else await proveCredential(admin, f.actor.credential);
      async function refuse(sql: string, params: unknown[], message: string) {
        await admin.query("savepoint boundary");
        await admin.query(`set local role ${role}`);
        await expect(admin.query(sql, params)).rejects.toMatchObject({ code: "42501", message });
        await admin.query("rollback to boundary");
        await admin.query("release boundary");
      }
      for (const row of actions.rows) {
        if (confirmed && row.assistant === "confirmable") continue;
        const id = randomUUID();
        const args = [row.action_id, row.action_version, row.target_kind, contact];
        await refuse("select weft.admit_person_action($1,$2,$3,$4)", args, "assistant_excluded");
        await admin.query(
          `insert into weft.action_attempts(company_id,id,actor_kind,actor_name,via,action_id,action_version,target_kind,target_id,state,lease_owner,lease_expires_at,connection,confirmation)
       values ($1,$2,'user',$3,'mcp',$4,$5,$6,$7,'pending','fixture',now()+interval '1 minute',$8,$9)`,
          [company, id, web.id, ...args, connection, confirmation],
        );
        await refuse(
          "select weft.team_effect($1,$2,$3,$4)",
          [id, row.action_id, row.target_kind, contact],
          "assistant_excluded",
        );
      }
      for (const action of ["core.person.roles_set", "core.person.sites_set"])
        await refuse(
          "select weft.admit_person_action($1,1,'user',$2)",
          [action, web.id],
          "self_change_web_only",
        );
      await refuse(
        "select weft.quote_create($1,$2,$3,null,'title',1)",
        [randomUUID(), randomUUID(), contact],
        "assistant_excluded",
      );
      await refuse(
        "select weft.quote_line_add($1,$2,$3,'text',null,'text',1,null,1)",
        [randomUUID(), randomUUID(), randomUUID()],
        "assistant_excluded",
      );
      if (confirmed)
        for (const sql of [
          "select weft.notification_unread_count()",
          "select weft.notification_preferences_for()",
          "select weft.appearance_for()",
          "select * from weft.contact_file_download(null,null)",
        ])
          await refuse(sql, [], "web credential required");
    } finally {
      await admin.query("rollback");
    }
  }
});

it("rejects undo when the inverse is browser-only", async () => {
  const { web, business, company, assistant, actor } = f;
  const status = (await readContactStatuses(business, company, web))[0];
  if (!status) throw new Error("Missing status");
  await editContactStatus(business, company, web, status.id, {
    label: "Updated",
    colour: status.colour,
  });
  const fact = (await readRecordHistory(business, company, web, "contact_status", status.id))
    ?.rows[0];
  if (!fact?.canUndo) throw new Error("Expected an undoable edit");
  await expect(
    undoHistory(assistant, company, actor, "contact_status", status.id, fact.id),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  await undoHistory(business, company, web, "contact_status", status.id, fact.id);
});

it("rechecks the person's grants and revokes on membership loss, administrative reset and deactivation", async () => {
  const { admin, company, contact, web, business, assistant } = f;
  const role = (
    await admin.query(
      "update weft.roles set assistants_allowed=true where ready_key='read_only' returning id",
    )
  ).rows[0].id;
  for (const event of ["membership", "reset", "deactivation"]) {
    const id = await createPerson(
      business,
      company,
      web,
      { name: "Demo", email: `${event}@example.test` },
      async () => "fixture",
    );
    await setPersonRoles(business, company, web, id, [role]);
    await openFullSession(db, id);
    const grant = await fixtureCredential(admin, company, id);
    await expect(
      addContactNote(assistant, company, grant.actor, contact, "no"),
    ).rejects.toBeInstanceOf(ActionDeniedError);
    if (event === "membership") await setPersonRoles(business, company, web, id, []);
    if (event === "reset") await resetSecondFactor(business, company, web, id);
    if (event === "deactivation") await deactivatePerson(business, company, web, id);
    expect(
      (
        await admin.query("select state from weft.assistant_connections where id=$1", [
          grant.connection,
        ])
      ).rows[0].state,
    ).toBe("revoked");
    await expect(check(grant.actor)).rejects.toMatchObject(denied);
  }
});

it("invalidates both token kinds on sign-in lockout even if recovery beats cleanup", async () => {
  const { admin, company, web, runtime } = f;
  const key = await issue("write", "key");
  const grant = await issue();
  const keys = twoFactorKeys(randomUUID());
  const secret = sealTotpSecret(keys, web.id, randomBytes(20));
  const code = generateRecoveryCodes()[0] as string;
  await admin.query(
    "update weft_auth.two_factors set secret=$1,failed_attempts=4 where user_id=$2",
    [secret, web.id],
  );
  await admin.query("insert into weft_auth.recovery_codes(user_id,code_hash) values ($1,$2)", [
    web.id,
    hashRecoveryCode(web.id, code.replaceAll("-", "")),
  ]);
  const session = { userId: web.id, sessionToken: await openPasswordSession(db, web.id) };
  const old = await open(grant.actor);
  const waiting = await f.assistant.connect();
  try {
    await waiting.query("begin");
    await waiting.query("select set_config('weft.company_id',$1,true)", [company]);
    await proveCredential(waiting, grant.actor.credential);
    await waiting.query("select weft.touch_person_attempt($1,60)", [old]);
    // Sign-in must complete while another session owns the team lock.
    await admin.query("begin");
    await admin.query("select weft.lock_team($1)", [company]);
    const write = waiting
      .query("select weft.contact_add_note($1,$2,'no')", [old, f.contact])
      .catch((e) => e);
    try {
      const result = await verifyTotpCode(runtime, company, keys, { ...session, code: "invalid" });
      expect(result).toMatchObject({ ok: false, reason: "locked" });
    } finally {
      await admin.query("commit");
    }
    expect(await write).toMatchObject(denied);
  } finally {
    await waiting.query("rollback");
    waiting.release();
  }
  expect(await fail(old)).toBe("failed");
  expect((await useRecoveryCode(runtime, company, { ...session, code })).ok).toBe(true);
  for (const { actor } of [key, grant]) await expect(check(actor)).rejects.toMatchObject(denied);
  const fresh = await issue();
  expect(await check(fresh.actor)).toBe(web.id);
  await cleanup();
  expect(await check(fresh.actor)).toBe(web.id);
  const rows = await admin.query("select state from weft.assistant_connections where id=any($1)", [
    [key.connection, grant.connection],
  ]);
  expect(rows.rows).toEqual([{ state: "revoked" }, { state: "revoked" }]);
  expect(
    (
      await admin.query("select id from weft.assistant_tokens where connection=any($1)", [
        [key.connection, grant.connection],
      ])
    ).rows,
  ).toEqual([]);
});

it("applies switch and role loss in the same commit, including revocation facts", async () => {
  for (const [table, column] of [
    ["roles", "assistants_allowed"],
    ["companies", "assistants_enabled"],
  ]) {
    const { actor, connection } = await issue();
    const where = table === "roles" ? "where ready_key='owner'" : "";
    await f.admin.query(`update weft.${table} set ${column}=false ${where}`);
    await expect(check(actor)).rejects.toMatchObject(denied);
    await f.admin.query(`update weft.${table} set ${column}=true ${where}`);
    await expect(check(actor)).rejects.toMatchObject(denied);
    expect(
      (
        await f.admin.query(
          "select id from weft.audit_facts where action_id='core.assistant.revoked' and target_id=$1",
          [connection],
        )
      ).rowCount,
    ).toBe(1);
  }
});

it("checks each pair of active paths on two connections at an advisory barrier", async () => {
  const paths = [
    "write",
    "fail",
    "reconcile",
    "revoke",
    "lockout",
    "password",
    "cleanup",
    "use",
  ] as const;
  type Path = (typeof paths)[number];
  const { admin, company, web } = f;
  const clients = {
    assistant: await db.connect(ASSISTANT_ROLE),
    jobs: await db.connect(JOBS_ROLE),
    policy: await db.connect(MIGRATOR_ROLE),
    auth: await db.connect(RUNTIME_ROLE),
  };
  const role = (path: Path) =>
    path === "write" || path === "fail" || path === "use"
      ? "assistant"
      : path === "cleanup" || path === "reconcile"
        ? "jobs"
        : path === "revoke"
          ? "policy"
          : "auth";
  const second = {
    assistant: await db.connect(ASSISTANT_ROLE),
    jobs: await db.connect(JOBS_ROLE),
    auth: await db.connect(RUNTIME_ROLE),
    policy: clients.policy,
  };
  for (const [index, left] of paths.entries())
    for (const right of paths.slice(index + 1)) {
      const pair = [left, right];
      const { actor, connection } = await issue();
      const call = await open(
        actor,
        pair.includes("reconcile") && !pair.includes("write") ? 0 : 60,
      );
      if (pair.includes("cleanup")) {
        const stale = await issue();
        await admin.query("update weft.assistant_connections set expires_at=now() where id=$1", [
          stale.connection,
        ]);
      }
      const key = 100 + index;
      await admin.query("select pg_advisory_lock($1)", [key]);
      const run = async (client: pg.Client, path: Path) => {
        await client.query("begin");
        try {
          await client.query("set local lock_timeout='2s'");
          await client.query("select set_config('weft.company_id',$1,true)", [company]);
          if (path === "write" || path === "use") await proveCredential(client, actor.credential);
          await client.query("select pg_advisory_xact_lock_shared($1)", [key]);
          switch (path) {
            case "write":
              await effect(client, call);
              break;
            case "fail":
              await client.query("select weft.fail_person_call($1,'fixture')", [call]);
              break;
            case "reconcile":
              await client.query("select weft.reconcile_expired_attempts()");
              break;
            case "revoke":
              await client.query("select weft.revoke_assistant($1)", [connection]);
              break;
            case "lockout":
              await client.query("select id from weft_auth.users where id=$1 for update", [web.id]);
              await client.query(
                "update weft_auth.two_factors set locked_at=now() where user_id=$1",
                [web.id],
              );
              break;
            case "password":
              await client.query(
                "update weft_auth.users set credential_version=credential_version+1 where id=$1",
                [web.id],
              );
              break;
            case "cleanup":
              await client.query("select weft.sweep_assistants()");
              break;
            case "use":
              await client.query("select weft.record_assistant_use($1)", [connection]);
              break;
          }
          await client.query("commit");
          return "ok";
        } catch (error) {
          await client.query("rollback");
          return (error as { code: string }).code;
        }
      };
      const running = Promise.all([
        run(clients[role(left)], left),
        run(second[role(right)], right),
      ]);
      try {
        await expect
          .poll(
            async () =>
              Number(
                (
                  await admin.query(
                    "select count(*) from pg_locks where locktype='advisory' and objid=$1 and not granted",
                    [key],
                  )
                ).rows[0].count,
              ),
            { interval: 5, timeout: 1500 },
          )
          .toBe(2);
      } finally {
        await admin.query("select pg_advisory_unlock($1)", [key]);
      }
      const outcomes = await running;
      const invalidated = pair.some((p) => p === "lockout" || p === "password" || p === "revoke");
      for (const [i, path] of pair.entries()) {
        const mayLose =
          (path === "write" && (invalidated || pair.includes("fail"))) ||
          (path === "use" && invalidated);
        expect(mayLose ? ["ok", "42501"] : ["ok"], pair.join(" + ")).toContain(outcomes[i]);
      }
      const success = left === "write" && outcomes[0] === "ok";
      if (!success && !pair.includes("fail") && !pair.includes("reconcile")) await fail(call);
      const facts = await admin.query("select outcome from weft.audit_facts where id=$1", [call]);
      expect(facts.rows, pair.join(" + ")).toEqual([{ outcome: success ? "succeeded" : "failed" }]);
      const used = await admin.query(
        "select day from weft.assistant_connection_use where connection=$1",
        [connection],
      );
      expect(used.rowCount).toBe(right === "use" && outcomes[1] === "ok" ? 1 : 0);
      if (pair.includes("lockout"))
        await admin.query("update weft_auth.two_factors set locked_at=null where user_id=$1", [
          web.id,
        ]);
      if (invalidated) await expect(check(actor)).rejects.toMatchObject(denied);
      else expect(await check(actor)).toBe(web.id);
    }
}, 30000);
