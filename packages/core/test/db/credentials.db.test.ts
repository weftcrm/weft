// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import { createActionRegistry } from "../../src/audit.ts";
import { reviewConfirmation } from "../../src/confirmations.ts";
import { proveCredential } from "../../src/credentials.ts";
import { loadFixture } from "../../src/fixture.ts";
import { functionClass, INTENDED_GRANTS } from "../../src/grants.ts";
import {
  ActionDeniedError,
  ASSISTANT_ROLE,
  addContactActivity,
  addContactNote,
  BUSINESS_ROLE,
  changePassword,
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
  readNotifications,
  readRecordHistory,
  resetSecondFactor,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import {
  completePasswordReset,
  hashResetToken,
  resetLinkKey,
  resetToken,
} from "../../src/password-reset.ts";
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
import { requestConfirmation } from "./confirmation-request.ts";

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
    for (const signature of signatures) {
      const classification = functionClass(signature);
      if (role === ASSISTANT_ROLE)
        expect(classification, signature).toMatch(/^assistant-(read|write)$/);
      if (role === BUSINESS_ROLE)
        expect(classification, signature).toMatch(/^(web-only|assistant-read|assistant-write)$/);
      if (classification === "web-only") expect(role, signature).toBe(BUSINESS_ROLE);
      if (classification === "oauth-backchannel") expect(role, signature).toBe(RUNTIME_ROLE);
    }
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
  await setPersonSites(business, company, web, web.id, []);
  expect(await readContactFiles(business, company, web, contact)).toEqual([]);
  expect(await readContactFiles(assistant, company, actor, contact)).toEqual([]);
  await setPersonSites(business, company, web, web.id, [f.siteId]);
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
  expect(history?.rows).toContainEqual(
    expect.objectContaining({ actorName: "Demo Owner", assistantLabel: "Demo" }),
  );
  const read = await issue("read");
  expect(await readContacts(assistant, company, read.actor)).toHaveLength(1);
  await expect(
    addContactNote(assistant, company, read.actor, contact, "no"),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  await expect(open(actor, 60, "web")).rejects.toMatchObject(denied);
});

it("attributes delegated task notifications to the same person and app as history", async () => {
  const { admin, company, web, contact, business, assistant } = f;
  const person = await createPerson(
    business,
    company,
    web,
    { name: "Demo Assigner", email: "assigner@example.test" },
    async () => "fixture",
  );
  const owner = (await admin.query("select id from weft.roles where ready_key='owner'")).rows[0].id;
  await setPersonRoles(business, company, web, person, [owner]);
  await openFullSession(db, person);
  const grant = await fixtureCredential(admin, company, person);
  await addContactActivity(assistant, company, grant.actor, contact, {
    kind: "task",
    title: "Follow up",
    localTime: "2030-05-08T10:00",
    assignee: web.id,
  });
  await setPersonRoles(business, company, web, person, []);
  const attribution = { actorName: "Demo Assigner", assistantLabel: "Demo" };
  expect((await readNotifications(business, company, web)).rows[0]).toMatchObject(attribution);
  expect(
    (await readRecordHistory(business, company, web, "contact", contact))?.rows[0],
  ).toMatchObject(attribution);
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

// Shared-runner CI duration reached 4190 ms, including database creation.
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
}, 15_000);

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
    `select action_id,action_version,target_kind,assistant from weft_meta.actions order by action_id,action_version`,
  );
  expect(actions.rows.length).toBeGreaterThan(40);
  for (const confirmed of [false, true]) {
    // Build impossible states with fixture privileges, then run each check as the actual login role.
    const role = confirmed ? BUSINESS_ROLE : ASSISTANT_ROLE;
    await admin.query("begin");
    try {
      await admin.query("select set_config('weft.company_id',$1,true)", [company]);
      await admin.query(
        `grant execute on function weft.team_effect(uuid,text,text,uuid), weft.team_effect(uuid,text,text,uuid,jsonb), weft.audit_admitted(text,text,text,integer,text,uuid), weft.check_assistant_action(text,integer,uuid) to ${role}`,
      );
      const confirmation = confirmed ? randomUUID() : null;
      if (confirmed) {
        await admin.query(
          `insert into weft.assistant_confirmations(company_id,id,connection,decided_session,state,approved_until)
       select $1,$2,$3,id,'approved',now()+interval '1 minute' from weft_auth.sessions where token=$4`,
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
      // Most actions have no shipped inverse. Give a real visible event
      // each possible inverse in turn, retaining the actual proof, anchor,
      // attempt, target and undo checks. The fixture rolls back with the grants.
      const source = (
        await admin.query(
          "select id from weft.audit_facts where action_id='core.contact.created' and target_id=$1",
          [contact],
        )
      ).rows[0].id;
      await admin.query(`create or replace function weft.history_inverse(p_person uuid, f weft.audit_facts)
        returns jsonb language sql stable set search_path = '' as $$
          select current_setting('fixture.inverse')::jsonb where f.id is not null
        $$`);
      if (!confirmed) {
        // Keep the inverse ordinary. Change only the source category, then
        // only its provenance, so neither refusal can come from the inverse.
        const call = randomUUID();
        await admin.query(
          "select weft.open_person_attempt($1,'mcp',$2,1,'contact',$3,'fixture',60)",
          [call, note, contact],
        );
        await admin.query("select set_config('fixture.inverse',$1,true)", [
          { action: `${note}@1`, kind: "contact", id: contact, input: {} },
        ]);
        const sql = "select weft.prepare_history_undo($1,'contact',$2,$3)";
        const args = [call, contact, source];
        await admin.query(`set local role ${role}`);
        await admin.query(sql, args);
        await admin.query("reset role");
        await admin.query(`alter function weft.history_anchor_fact(text,uuid,uuid) rename to original_anchor;
          create function weft.history_anchor_fact(p_kind text,p_anchor uuid,p_fact uuid) returns weft.audit_facts
          language plpgsql stable set search_path='' as $$
          declare src weft.audit_facts:=weft.original_anchor(p_kind,p_anchor,p_fact);
          begin
            if current_setting('fixture.source')='action' then src.action_id:='core.contact.merged';
            else src.confirmation:=gen_random_uuid(); end if;
            return src;
          end $$`);
        for (const category of ["action", "confirmation"]) {
          await admin.query("select set_config('fixture.source',$1,true)", [category]);
          await refuse(sql, args, "assistant_excluded");
        }
        await admin.query(`drop function weft.history_anchor_fact(text,uuid,uuid);
          alter function weft.original_anchor(text,uuid,uuid) rename to history_anchor_fact`);
      }
      for (const row of actions.rows) {
        if (!confirmed && row.assistant === "exposed") continue;
        const id = randomUUID();
        const args = [row.action_id, row.action_version, row.target_kind, contact];
        await refuse("select weft.admit_person_action($1,$2,$3,$4)", args, "assistant_excluded");
        await refuse(
          "select weft.audit_admitted('user',$1,$2,$3,$4,$5)",
          [web.id, ...args],
          "assistant_excluded",
        );
        await admin.query(
          `insert into weft.action_attempts(company_id,id,actor_kind,actor_name,via,action_id,action_version,target_kind,target_id,state,lease_owner,lease_expires_at,connection,confirmation)
       values ($1,$2,'user',$3,'mcp',$4,$5,$6,$7,'pending','fixture',now()+interval '1 minute',$8,$9)`,
          [company, id, web.id, ...args, connection, confirmation],
        );
        await admin.query("select set_config('fixture.inverse',$1,true)", [
          {
            action: `${row.action_id}@${row.action_version}`,
            kind: row.target_kind,
            id: contact,
            input: {},
          },
        ]);
        await refuse(
          "select weft.prepare_history_undo($1,'contact',$2,$3)",
          [id, contact, source],
          "assistant_excluded",
        );
        await refuse(
          "select weft.team_effect($1,$2,$3,$4,'{}'::jsonb)",
          [id, row.action_id, row.target_kind, contact],
          "assistant_excluded",
        );
        await refuse(
          "select weft.team_effect($1,$2,$3,$4)",
          [id, row.action_id, row.target_kind, contact],
          "assistant_excluded",
        );
      }
      for (const action of ["core.person.roles_set", "core.person.sites_set"]) {
        const call = randomUUID();
        await admin.query(
          `insert into weft.action_attempts(company_id,id,actor_kind,actor_name,via,action_id,action_version,target_kind,target_id,state,lease_owner,lease_expires_at,connection,confirmation)
           values ($1,$2,'user',$3,'mcp',$4,1,'user',$3::text::uuid,'pending','fixture',now()+interval '1 minute',$5,$6)`,
          [company, call, web.id, action, connection, confirmation],
        );
        for (const sql of [
          "select weft.team_effect($1,$2,'user',$3)",
          "select weft.team_effect($1,$2,'user',$3,'{}')",
        ])
          await refuse(sql, [call, action, web.id], "self_change_web_only");
        await refuse(
          "select weft.admit_person_action($1,1,'user',$2)",
          [action, web.id],
          "self_change_web_only",
        );
      }
      // Exercise the SQL entry points independently of the MCP schema.
      // Neither credential may omit the zero or supply a discount.
      for (const discount of [null, 1, 10000]) {
        await refuse(
          "select weft.quote_create($1,$2,$3,null,'title',$4)",
          [randomUUID(), randomUUID(), contact, discount],
          "assistant_excluded",
        );
        await refuse(
          "select weft.quote_line_add($1,$2,$3,'vendite.product',$4,'text',1,'standard',$5)",
          [randomUUID(), randomUUID(), randomUUID(), randomUUID(), discount],
          "assistant_excluded",
        );
      }
      // Nor may it set a price, even if a future grant exposes the functions to its login.
      const add =
        "weft.quote_line_add_priced(uuid,uuid,uuid,text,uuid,text,integer,text,integer,bigint,boolean)";
      const price = "weft.quote_line_price(uuid,uuid,uuid,bigint,bigint,boolean)";
      const more = [
        "weft.quote_line_discount(uuid,uuid,uuid,integer,bigint,integer,bigint,boolean)",
        "weft.quote_discount_set(uuid,uuid,integer,bigint,bigint,bigint,boolean)",
        "weft.quote_line_add_less(uuid,uuid,uuid,text,uuid,text,integer,text,bigint,boolean,bigint)",
      ];
      const held = await admin.query(
        "select r, has_function_privilege('weft_assistant',r,'execute') as may from unnest($1::text[]) r",
        [[add, price, ...more]],
      );
      if (!confirmed) expect(held.rows.map((row) => row.may)).toEqual(Array(5).fill(false));
      await admin.query(`grant execute on function ${[add, price, ...more]} to ${role}`);
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      for (const [sql, params] of [
        [
          "select weft.quote_line_add_priced($1,$2,$3,'vendite.note',null,'text',1,'standard',0,1,true)",
          ids,
        ],
        ["select weft.quote_line_price($1,$2,$3,1,2)", ids],
        ["select weft.quote_line_discount($1,$2,$3,0,1,0,null,false)", ids],
        ["select weft.quote_discount_set($1,$2,0,1,null,1,false)", ids.slice(1)],
        [
          "select weft.quote_line_add_less($1,$2,$3,'vendite.note',null,'text',1,'standard',2,true,1)",
          ids,
        ],
      ] as const)
        await refuse(sql, [...params], "assistant_excluded");
      if (!confirmed)
        await admin.query(
          "grant execute on function weft.order_write(uuid,uuid,uuid,jsonb) to weft_assistant",
        );
      await refuse(
        "select weft.order_write($1,$2,$3,$4)",
        [randomUUID(), randomUUID(), randomUUID(), { discountBps: 100 }],
        "assistant_excluded",
      );
      for (const own of [{ unitMinor: "1" }, { vatIncluded: true }, { discountMinor: "1" }])
        await refuse(
          "select weft.order_write($1,$2,$3,$4)",
          [randomUUID(), randomUUID(), randomUUID(), { discountBps: 0, ...own }],
          "assistant_excluded",
        );
      // Even if a future grant exposes the browser preferences to the
      // assistant login, the SQL credential check must refuse both proofs.
      await admin.query(`grant execute on function weft.person_appearance_set(text,boolean),
        weft.notification_preferences_set(text,boolean,boolean,text) to ${role}`);
      for (const sql of [
        "select weft.person_appearance_set('light',true)",
        "select weft.notification_preferences_set('task_assigned',true,true,'en')",
      ])
        await refuse(sql, [], "web credential required");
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

it("skips the team lock when only usable or recently revoked connections remain", async () => {
  await cleanup();
  await f.admin.query("begin");
  try {
    await f.admin.query("select weft.lock_team($1)", [f.company]);
    await withCompany(jobs, f.company, async (client) => {
      await client.query("set local lock_timeout='500ms'");
      expect((await client.query("select weft.sweep_assistants() as n")).rows).toEqual([{ n: 0 }]);
    });
  } finally {
    await f.admin.query("rollback");
  }
});

it("races every pair of assistant, team, sign-in and worker paths at the effect transaction", async () => {
  const paths = [
    "write",
    "fail",
    "reconcile",
    "cleanup",
    "use",
    "roles",
    "deactivate",
    "resetFactor",
    "lockout",
    "password",
    "resetPassword",
    "request",
    "decision",
    "bind",
    "confirmed",
    "revoke",
    "switch",
  ] as const;
  type Path = (typeof paths)[number];
  const { admin, company, web, business, assistant } = f;
  // Sign-in translates some transaction failures into ordinary refusals. Check
  // the server errors too, so a deadlock or lock timeout cannot count as one.
  const runtime = db.pool(RUNTIME_ROLE);
  const lockErrors: string[] = [];
  runtime.on("connect", (client) => {
    client.connection.on("errorMessage", ({ code }: pg.DatabaseError) => {
      if (code === "40P01" || code === "55P03") lockErrors.push(code);
    });
  });
  const keys = twoFactorKeys(randomUUID());
  const links = resetLinkKey(randomUUID());
  const owner = (await admin.query("select id from weft.roles where ready_key='owner'")).rows[0].id;
  // The public team and sign-in APIs each use several transactions. Pause only the
  // lease renewal inside the effect, after admission and before the handler's locks.
  const key = 43210;
  const policy = db.pool(MIGRATOR_ROLE);
  const action = "core.contact.status_changed_many";
  const status = (
    await admin.query("select id from weft.contact_statuses where type='lost' limit 1")
  ).rows[0].id;
  const input = { contacts: [f.contact], status };
  await admin.query(`
    create function public.pause_effect() returns trigger language plpgsql as $$
    begin
      if session_user in ('weft_runtime','weft_business') then
        set local lock_timeout = '2s';
        perform pg_advisory_xact_lock_shared(${key});
      end if;
      return new;
    end $$;
    create trigger pause_effect before update of lease_expires_at on weft.action_attempts
      for each row when (new.state = 'pending') execute function public.pause_effect()`);
  for (const [index, left] of paths.entries())
    for (const right of paths.slice(index + 1)) {
      const pair = [left, right];
      const label = pair.join(" + ");
      const userId = await createPerson(
        business,
        company,
        web,
        { name: "Demo", email: `${left}-${right}@example.test` },
        async () => "fixture",
      );
      await setPersonRoles(business, company, web, userId, [owner]);
      const sessionToken = await openFullSession(db, userId);
      const { actor, connection } = await fixtureCredential(admin, company, userId);
      const call = await open(
        actor,
        pair.includes("reconcile") && !pair.includes("write") ? 0 : 60,
      );
      // A write has a live lease. Give the worker a different expired attempt
      // in that pair, otherwise its scan would always find an empty queue.
      const expired =
        pair.includes("write") && pair.includes("reconcile") ? await open(actor, 0) : undefined;
      const browser = {
        kind: "user",
        id: userId,
        credential: { kind: "web", session: sessionToken },
      } as const;
      async function prepare(approve: boolean) {
        const id = await requestConfirmation(assistant, company, actor, {
          action,
          target: f.contact,
          input,
        });
        const review = await reviewConfirmation(business, company, browser, id);
        if (review.state !== "pending" || !review.nonce) throw new Error("Missing challenge");
        const decision = {
          decision: "approved",
          nonce: review.nonce,
          digest: review.digest,
        } as const;
        if (approve) await reviewConfirmation(business, company, browser, id, decision);
        return { id, ...decision };
      }
      const page = pair.includes("decision") ? await prepare(false) : undefined;
      const approval = pair.includes("bind") ? await prepare(true) : undefined;
      const bound = pair.includes("confirmed") ? await prepare(true) : undefined;
      const confirmedCall = randomUUID(),
        bindingCall = randomUUID();
      const bind = (client: pg.ClientBase, id: string) =>
        client.query("select weft.open_person_attempt($1,'mcp',$2,1,'contact',$3,'fixture',60)", [
          id,
          action,
          f.contact,
        ]);
      if (bound)
        await withCompany(business, company, async (client) => {
          await proveCredential(client, {
            kind: "confirmed",
            session: sessionToken,
            confirmation: bound.id,
          });
          await bind(client, confirmedCall);
        });
      let login = "";
      if (pair.includes("lockout")) {
        login = await openPasswordSession(db, userId);
        await admin.query(
          "update weft_auth.two_factors set secret=$1,failed_attempts=4 where user_id=$2",
          [sealTotpSecret(keys, userId, randomBytes(20)), userId],
        );
      }
      const reset = randomUUID();
      const token = resetToken(links, reset);
      if (pair.includes("resetPassword"))
        await admin.query(
          `insert into weft_auth.password_resets(id,user_id,token_hash,credential_version,expires_at)
          select $1,id,$2,credential_version,now()+interval '1 hour' from weft_auth.users where id=$3`,
          [reset, hashResetToken(token), userId],
        );
      const stale = pair.includes("cleanup")
        ? await fixtureCredential(admin, company, userId)
        : undefined;
      if (stale) {
        await admin.query("update weft.assistant_connections set expires_at=now() where id=$1", [
          stale.connection,
        ]);
      }
      const run = async (path: Path) => {
        switch (path) {
          case "roles":
            return setPersonRoles(business, company, web, userId, []);
          case "deactivate":
            return deactivatePerson(business, company, web, userId);
          case "resetFactor":
            return resetSecondFactor(business, company, web, userId);
          case "lockout": {
            const result = await verifyTotpCode(runtime, company, keys, {
              userId,
              sessionToken: login,
              code: "invalid",
            });
            return result.ok ? "unexpected success" : result.reason;
          }
          case "password": {
            const result = await changePassword(
              runtime,
              company,
              { userId, sessionToken },
              async (hash) => hash === "fixture",
              async () => "changed",
            );
            return result.ok ? "changed" : result.reason;
          }
          case "resetPassword": {
            const result = await completePasswordReset(
              runtime,
              company,
              links,
              { token },
              async () => "reset",
            );
            return result.ok ? "reset" : result.reason;
          }
        }
        // These are the SQL entry points used by the adapter and the worker.
        const pool =
          path === "cleanup" || path === "reconcile"
            ? jobs
            : path === "revoke" || path === "switch"
              ? policy
              : path === "decision" || path === "bind" || path === "confirmed"
                ? business
                : assistant;
        return withCompany(pool, company, async (client) => {
          await client.query("set local lock_timeout='2s'");
          if (path === "write" || path === "use" || path === "request")
            await proveCredential(client, actor.credential);
          if (path === "decision") await proveCredential(client, browser.credential);
          if (path === "confirmed" || path === "bind") {
            const review = path === "confirmed" ? bound : approval;
            if (!review) throw new Error("Missing approval");
            await proveCredential(client, {
              kind: "confirmed",
              session: sessionToken,
              confirmation: review.id,
            });
          }
          await client.query("select pg_advisory_xact_lock_shared($1)", [key]);
          switch (path) {
            case "switch":
              await client.query("select weft.lock_team($1)", [company]);
              await client.query("update weft.companies set assistants_enabled=false");
              break;
            case "revoke":
              await client.query("select weft.revoke_assistant($1)", [connection]);
              break;
            case "request":
              await client.query(
                "select weft.assistant_request('contact.status_bulk',$1,$2,$3,gen_random_uuid()::text)",
                [action, f.contact, input],
              );
              break;
            case "decision":
              await client.query("select weft.review_confirmation($1,'approved',$2,$3)", [
                page?.id,
                page?.nonce,
                page?.digest,
              ]);
              break;
            case "bind":
              await bind(client, bindingCall);
              break;
            case "confirmed": {
              const child = randomUUID();
              await client.query("select weft.touch_person_attempt($1,60)", [confirmedCall]);
              await client.query("select weft.contact_set_status_many($1,$2,$3)", [
                confirmedCall,
                input.contacts,
                status,
              ]);
              await client.query(
                "select weft.open_person_attempt($1,'mcp','core.contact.status_changed',1,'contact',$2,'fixture',60,$3)",
                [child, f.contact, confirmedCall],
              );
              await client.query("select weft.contact_set_status($1,$2,$3)", [
                child,
                f.contact,
                status,
              ]);
              await client.query("select weft.finish_confirmed_step($1,'fixture',null)", [child]);
              await client.query("select weft.finish_confirmed_root($1,'fixture',null)", [
                confirmedCall,
              ]);
              break;
            }
            case "write":
              return effect(client, call);
            case "fail":
              await client.query("select weft.fail_person_call($1,'fixture')", [call]);
              if (bound)
                await client.query("select weft.fail_person_call($1,'fixture')", [confirmedCall]);
              break;
            case "reconcile":
              await client.query("select weft.reconcile_expired_attempts()");
              break;
            case "cleanup":
              await client.query("select weft.sweep_assistants()");
              break;
            case "use":
              await client.query("select weft.record_assistant_use($1)", [connection]);
              break;
          }
        });
      };
      await admin.query("select pg_advisory_lock($1)", [key]);
      const running = Promise.allSettled(pair.map(run));
      try {
        await expect
          .poll(
            async () =>
              Number(
                (
                  await admin.query(
                    "select count(*) from pg_locks where database=(select oid from pg_database where datname=current_database()) and locktype='advisory' and objid=$1 and not granted",
                    [key],
                  )
                ).rows[0].count,
              ),
            { interval: 5, timeout: 1500, message: label },
          )
          .toBe(2);
      } finally {
        await admin.query("select pg_advisory_unlock($1)", [key]);
      }
      const outcomes = await running;
      expect(lockErrors, label).toEqual([]);
      if (pair.includes("password") && pair.includes("resetPassword")) {
        expect(
          [
            ["changed", "link"],
            ["refused", "reset"],
          ],
          label,
        ).toContainEqual(outcomes.map((result) => result.status === "fulfilled" && result.value));
      }
      const closesSessions = pair.includes("deactivate") || pair.includes("resetFactor");
      const passwordEvent = pair.includes("password") || pair.includes("resetPassword");
      const adminEvent =
        closesSessions ||
        pair.includes("roles") ||
        pair.includes("switch") ||
        pair.includes("revoke");
      const invalidated = adminEvent || passwordEvent || pair.includes("lockout");
      for (const [i, path] of pair.entries()) {
        const outcome = outcomes[i];
        if (path === "lockout" || path === "password" || path === "resetPassword") {
          const success = path === "lockout" ? "locked" : path === "password" ? "changed" : "reset";
          const mayLose =
            closesSessions ||
            (path === "lockout" && passwordEvent) ||
            (pair.includes("password") && pair.includes("resetPassword"));
          expect(outcome?.status, label).toBe("fulfilled");
          const allowed = mayLose
            ? [success, path === "resetPassword" ? "link" : "refused"]
            : [success];
          if (outcome?.status === "fulfilled") expect(allowed, label).toContain(outcome.value);
        } else if (outcome?.status === "rejected") {
          const mayLose =
            (path === "write" && (invalidated || pair.includes("fail"))) ||
            (path === "use" && invalidated) ||
            (["decision", "request", "bind", "confirmed"].includes(path) && invalidated) ||
            (path === "confirmed" && pair.includes("fail"));
          if (!mayLose) throw outcome.reason;
          expect(outcome.reason, label).toMatchObject(denied);
        }
      }
      if (pair.includes("switch"))
        await admin.query("update weft.companies set assistants_enabled=true");
      if (bound) {
        const succeeded = outcomes[pair.indexOf("confirmed")]?.status === "fulfilled";
        if (!succeeded) await fail(confirmedCall);
        expect(
          (
            await admin.query("select state from weft.assistant_confirmations where id=$1", [
              bound.id,
            ])
          ).rows,
          label,
        ).toEqual([{ state: succeeded ? "done" : "failed" }]);
      }
      if (approval && outcomes[pair.indexOf("bind")]?.status === "fulfilled")
        await fail(bindingCall);
      if (expired)
        expect(
          (await admin.query("select outcome from weft.audit_facts where id=$1", [expired])).rows,
          label,
        ).toEqual([{ outcome: "failed" }]);
      const success = left === "write" && outcomes[0]?.status === "fulfilled";
      if (!success && !pair.includes("fail") && !pair.includes("reconcile")) await fail(call);
      const facts = await admin.query("select outcome from weft.audit_facts where id=$1", [call]);
      expect(facts.rows, label).toEqual([{ outcome: success ? "succeeded" : "failed" }]);
      const used = await admin.query(
        "select day from weft.assistant_connection_use where connection=$1",
        [connection],
      );
      expect(used.rowCount, label).toBe(
        pair.includes("use") && outcomes[pair.indexOf("use")]?.status === "fulfilled" ? 1 : 0,
      );
      const revoked = [...(adminEvent ? [connection] : []), ...(stale ? [stale.connection] : [])];
      if (revoked.length) {
        const retired = await admin.query(
          "select id from weft.assistant_connections where id=any($1) and state='revoked'",
          [revoked],
        );
        expect(retired.rowCount, label).toBe(revoked.length);
      }
      if (invalidated) await expect(check(actor), label).rejects.toMatchObject(denied);
      else expect(await check(actor), label).toBe(userId);
    }
}, 60000);
