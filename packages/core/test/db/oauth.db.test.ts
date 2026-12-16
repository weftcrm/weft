// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { assistantFixture } from "../../src/assistant-demo.ts";
import { proveCredential } from "../../src/credentials.ts";
import { addContactNote, JOBS_ROLE, readNotifications, withCompany } from "../../src/index.ts";
import { createOAuthBackchannel } from "../../src/oauth.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

let db: TestDatabase;
let f: Awaited<ReturnType<typeof assistantFixture>>;
let client: string;
const issuer = "https://crm.example.test";
const resource = `${issuer}/mcp`;
const redirect = "https://app.example.test/callback";
const secret = () => randomBytes(32).toString("base64url");
const edge = secret();
const digest = (v: string) => createHash("sha256").update(v).digest();
const headers = { "x-weft-edge-secret": edge, "x-weft-client-ip": "192.0.2.1" };
const server = () => createOAuthBackchannel(f.runtime, f.company, issuer, edge);
const metadata = {
  client_name: "Example",
  redirect_uris: [redirect],
  token_endpoint_auth_method: "none",
};
const register = (handle = server()) =>
  handle(
    new Request(`${issuer}/oauth/register`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(metadata),
    }),
  );

beforeAll(async () => {
  db = await createTestDatabase();
  f = await assistantFixture(db);
  const response = await register();
  expect(response.status).toBe(201);
  const data = (await response.json()) as { client_id: string };
  expect("client_secret" in data).toBe(false);
  client = data.client_id;
});
afterAll(async () => {
  await db.drop();
});

type Form = Record<string, string>;
type Pair = { access_token: string; refresh_token: string; scope: string; expires_in: number };
function post(form: Form, path = "token") {
  return server()(
    new Request(`${issuer}/oauth/${path}`, {
      method: "POST",
      headers,
      credentials: "omit",
      body: new URLSearchParams(form),
    }),
  );
}
async function exchange(form: Form) {
  const response = await post(form);
  expect(response.status).toBe(200);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const pair = (await response.json()) as Pair;
  expect(/^wfa_[\w-]{43}$/.test(pair.access_token)).toBe(true);
  expect(/^wfr_[\w-]{43}$/.test(pair.refresh_token)).toBe(true);
  return pair;
}
async function invalid(form: Form, error = "invalid_grant") {
  const response = await post(form);
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: string }).error).toBe(error);
}
const refresh = (pair: Pair) => ({
  grant_type: "refresh_token",
  client_id: client,
  refresh_token: pair.refresh_token,
});
const revoke = (token: string, id = client) => post({ client_id: id, token }, "revoke");
const state = async (id: string) =>
  (await f.admin.query("select state from weft.assistant_connections where id=$1", [id])).rows[0]
    ?.state;
const proof = (token: string) =>
  withCompany(f.assistant, f.company, (c) => proveCredential(c, { kind: "assistant", token }));
const sweep = () =>
  withCompany(db.pool(JOBS_ROLE), f.company, (c) => c.query("select weft.sweep_assistants()"));

// Only the test administrator supplies the result of browser consent. All
// operations from registration through revocation use unprivileged roles.
async function consent(level = "write", age = "0 seconds", rid = randomBytes(12)) {
  const id = randomUUID(),
    code = `wfc_${secret()}`,
    verifier = secret();
  await f.admin.query(
    `with pending as (
    insert into weft.assistant_connections(company_id,id,person,label,kind,level,state,credential_version,generation,consented_at)
      select $1,$2,u.id,'Example','access',$3,'pending',u.credential_version,t.assistant_generation,now()-$4::interval
      from weft_auth.users u join weft_auth.two_factors t on t.user_id=u.id where u.id=$5 returning *
    )
    insert into weft.oauth_grants(company_id,rid,client,connection,resource,redirect_uri,challenge,code_hash,requested,granted,issued_at)
    select company_id,$6,$7,id,$8,$9,$10,$11,'write',level,consented_at from pending`,
    [
      f.company,
      id,
      level,
      age,
      f.web.id,
      rid,
      client,
      resource,
      redirect,
      digest(verifier),
      digest(code),
    ],
  );
  return {
    id,
    rid,
    form: {
      grant_type: "authorization_code",
      code,
      client_id: client,
      code_verifier: verifier,
      resource,
    },
  };
}

it("checks all bindings before activation and replay, then revokes and notifies once", async () => {
  const { id, form } = await consent();
  const bad = [
    { ...form, client_id: randomUUID() },
    { ...form, code_verifier: secret() },
    { ...form, resource: issuer },
    { ...form, redirect_uri: `${redirect}/` },
  ];
  const { resource: _, ...missing } = form;
  await invalid(missing);
  for (const request of bad) await invalid(request);
  expect(await state(id)).toBe("pending");
  const pair = await exchange(form);
  expect(pair.scope).toBe("read write");
  expect(pair.expires_in).toBe(3600);
  for (const request of bad) await invalid(request);
  expect(await proof(pair.access_token)).toBe(f.web.id);
  await invalid({ ...form, redirect_uri: redirect });
  expect(await state(id)).toBe("revoked");
  await expect(proof(pair.access_token)).rejects.toMatchObject({ code: "42501" });
  await invalid(refresh(pair));
  await invalid(form);
  expect(
    (await readNotifications(f.business, f.company, f.web)).rows.filter(
      (n) => n.kind === "assistant_reuse",
    ),
  ).toHaveLength(1);
  expect(
    (
      await f.admin.query(
        "select count(*)::int as n from weft.audit_facts where target_id=$1 and action_id='core.assistant.revoked'",
        [id],
      )
    ).rows[0].n,
  ).toBe(1);
});

it("retains a single immutable grant through cookie expiry and removes stale pending connections", async () => {
  const { id, rid } = await consent();
  await expect(consent("read", "0 seconds", rid)).rejects.toMatchObject({ code: "23505" });
  await expect(
    f.admin.query("update weft.oauth_grants set resource=$1 where connection=$2", [
      `${issuer}/other/mcp`,
      id,
    ]),
  ).rejects.toMatchObject({ code: "P0001" });
  await expect(
    f.admin.query("delete from weft.oauth_grants where connection=$1", [id]),
  ).rejects.toMatchObject({ code: "P0001" });
  const expired = await consent("read", "10 minutes");
  await invalid(expired.form);
  await sweep();
  expect(await state(expired.id)).toBeUndefined();
  expect(await state(id)).toBe("pending");
});

it("revokes a live client on a valid replay even after code expiry", async () => {
  const { id, form } = await consent();
  const pair = await exchange(form);
  // Advance the clock of the immutable test fixture as administrator.
  await f.admin.query("begin");
  try {
    await f.admin.query("alter table weft.oauth_grants disable trigger guard_grant");
    await f.admin.query(
      "update weft.oauth_grants set issued_at=now()-interval '11 minutes' where connection=$1",
      [id],
    );
    await f.admin.query("alter table weft.oauth_grants enable trigger guard_grant");
    await f.admin.query("commit");
  } finally {
    await f.admin.query("rollback");
  }
  await invalid({ ...form, code_verifier: secret() });
  expect(await proof(pair.access_token)).toBe(f.web.id);
  await invalid(form);
  expect(await state(id)).toBe("revoked");
  await expect(proof(pair.access_token)).rejects.toMatchObject({ code: "42501" });
});

it("checks client, resource and scope even for spent tokens and never counts refresh as use", async () => {
  const { id, form } = await consent("read");
  const pair = await exchange({ ...form, redirect_uri: redirect });
  const request = refresh(pair);
  const reject = async () => {
    await invalid({ ...request, client_id: randomUUID() });
    await invalid({ ...request, resource: `${resource}/` });
    await invalid({ ...request, scope: "read write" }, "invalid_scope");
  };
  await reject();
  const next = await exchange({ ...request, resource });
  expect(next.scope).toBe("read");
  await reject();
  expect(await proof(next.access_token)).toBe(f.web.id);
  expect(
    (await f.admin.query("select from weft.assistant_connection_use where connection=$1", [id]))
      .rowCount,
  ).toBe(0);
  await invalid(request);
  expect(await state(id)).toBe("revoked");
  await invalid(refresh(next));
});

it("enforces narrower access at the writer and ignores unknown and other-client revocations", async () => {
  const { id, form } = await consent();
  const pair = await exchange(form);
  const write = await exchange({ ...refresh(pair), scope: "write" });
  expect(write.scope).toBe("read write");
  const narrow = await exchange({ ...refresh(write), scope: "read" });
  expect(narrow.scope).toBe("read");
  const actor = {
    kind: "user",
    id: f.web.id,
    credential: { kind: "assistant", token: narrow.access_token },
  } as const;
  expect(await proof(narrow.access_token)).toBe(f.web.id);
  await expect(addContactNote(f.assistant, f.company, actor, f.contact, "test")).rejects.toThrow(
    /denied action core.contact.note_added/,
  );
  await addContactNote(
    f.assistant,
    f.company,
    { ...actor, credential: { kind: "assistant", token: write.access_token } },
    f.contact,
    "allowed",
  );
  for (const response of [
    await revoke(`wfr_${secret()}`),
    await revoke(narrow.refresh_token, randomUUID()),
    await revoke(narrow.access_token, randomUUID()),
  ])
    expect(response.status).toBe(200);
  expect(await state(id)).toBe("live");
  expect((await revoke(narrow.access_token)).status).toBe(200);
  expect(await state(id)).toBe("revoked");
  await invalid(refresh(narrow));
});

it("checks credential version, second-factor generation and enrollment on redemption", async () => {
  for (const column of ["generation", "credential_version"]) {
    const { id, form } = await consent();
    await f.admin.query(`update weft.assistant_connections set ${column}=${column}-1 where id=$1`, [
      id,
    ]);
    await invalid(form);
  }
  const { id, form } = await consent();
  await f.admin.query("update weft.roles set assistants_allowed=false where ready_key='owner'");
  try {
    await invalid(form);
  } finally {
    await f.admin.query("update weft.roles set assistants_allowed=true where ready_key='owner'");
  }
  expect(await state(id)).toBe("revoked");
  await invalid(form);
});

it("ends refresh after thirty idle days or ninety days even with recent use", async () => {
  for (const days of [30, 90]) {
    const { id, form } = await consent();
    const pair = await exchange(form);
    await f.admin.query(
      "update weft.assistant_connections set consented_at=now()-$1*interval '24 hours' where id=$2",
      [days, id],
    );
    if (days === 90)
      await f.admin.query(
        "insert into weft.assistant_connection_use(company_id,connection,day) values($1,$2,now())",
        [f.company, id],
      );
    await invalid(refresh(pair));
    await expect(proof(pair.access_token)).rejects.toMatchObject({ code: "42501" });
    await sweep();
    expect(await state(id)).toBe("expired");
  }
});

async function race(...calls: (() => Promise<Response>)[]) {
  // Establish all connections before the lock timeout starts running.
  const clients = await Promise.all(calls.map(() => f.runtime.connect()));
  for (const client of clients) client.release();
  await f.admin.query("begin");
  await f.admin.query("select weft.lock_team($1)", [f.company]);
  const pending = calls.map((call) => call());
  try {
    await expect
      .poll(
        async () =>
          (
            await f.admin.query(`select count(*)::int as n from pg_locks
      where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))`)
          ).rows[0].n,
        { interval: 10, timeout: 1000 },
      )
      .toBe(calls.length);
  } finally {
    await f.admin.query("commit");
  }
  return (await Promise.all(pending)).map((r) => r.status).sort();
}

it("leaves codes and refresh tokens usable when the team lock times out", async () => {
  const pending = await consent();
  const live = await consent();
  const pair = await exchange(live.form);
  await f.admin.query("begin");
  try {
    await f.admin.query("select weft.lock_team($1)", [f.company]);
    const responses = await Promise.all([
      post(pending.form),
      post(refresh(pair)),
      revoke(pair.access_token),
    ]);
    expect(responses.map((response) => response.status)).toEqual([503, 503, 503]);
  } finally {
    await f.admin.query("rollback");
  }
  expect(await state(pending.id)).toBe("pending");
  expect(await state(live.id)).toBe("live");
  expect(await proof(pair.access_token)).toBe(f.web.id);
  await exchange(pending.form);
  await exchange(refresh(pair));
}, 10000);

it("serializes competing redemption, refresh and revocation behind the team lock", async () => {
  const a = await consent();
  expect(
    await race(
      () => post(a.form),
      () => post(a.form),
    ),
  ).toEqual([200, 400]);
  expect(await state(a.id)).toBe("revoked");
  const b = await consent();
  const pair = await exchange(b.form);
  expect(
    await race(
      () => post(refresh(pair)),
      () => post(refresh(pair)),
    ),
  ).toEqual([200, 400]);
  expect(await state(b.id)).toBe("revoked");
  const c = await consent();
  const live = await exchange(c.form);
  const statuses = await race(
    () => post(c.form),
    () => post(refresh(live)),
    () => revoke(live.access_token),
  );
  expect([
    [200, 400, 400],
    [200, 200, 400],
  ]).toContainEqual(statuses);
  expect(await state(c.id)).toBe("revoked");
  await expect(proof(live.access_token)).rejects.toMatchObject({ code: "42501" });
});

it("limits concurrent registration by source, rolling hour and total clients, and releases stale slots", async () => {
  // Keep the original registration across the sweep even in a filtered run.
  const approved = await consent();
  const live = await exchange(approved.form);
  const enroll = (source: Buffer) =>
    withCompany(
      f.runtime,
      f.company,
      async (c) =>
        (await c.query("select weft.oauth_register('Test',$1,$2) as id", [[redirect], source]))
          .rows[0].id,
    );
  const source = randomBytes(32);
  expect(
    (await Promise.all(Array.from({ length: 12 }, () => enroll(source)))).filter(Boolean),
  ).toHaveLength(10);
  for (let i = 11; i < 60; i++) expect(await enroll(randomBytes(32))).toBeTruthy();
  expect(await enroll(randomBytes(32))).toBeNull();
  await f.admin.query("update weft.oauth_clients set created_at=now()-interval '2 hours'");
  await sweep();
  expect((await f.admin.query("select count(*)::int as n from weft.oauth_clients")).rows[0].n).toBe(
    1,
  );
  await f.admin.query(
    `insert into weft.oauth_clients(company_id,name,redirects,last_consent)
    select $1,'Test',$2,now()-interval '31 days' from generate_series(1,299)`,
    [f.company, [redirect]],
  );
  await f.admin.query("update weft.oauth_clients set created_at=now()-interval '32 days'");
  expect(await enroll(randomBytes(32))).toBeNull();
  await sweep();
  expect(await enroll(randomBytes(32))).toBeTruthy();
  expect(await proof(live.access_token)).toBe(f.web.id);
  expect((await revoke(live.refresh_token)).status).toBe(200);
  expect(await state(approved.id)).toBe("revoked");
});

it("keeps the OAuth routines separate from browser proofs and CRM operations", async () => {
  const routines = await f.admin.query<{ name: string; source: string; exposed: boolean }>(`
    select p.proname as name,p.prosrc as source,
      has_function_privilege('weft_runtime',p.oid,'execute') as exposed
    from pg_proc p where p.pronamespace='weft'::regnamespace and p.proname like 'oauth_%'
    order by p.proname`);
  expect(routines.rows.filter((r) => r.exposed).map((r) => r.name)).toEqual([
    "oauth_client",
    "oauth_redeem",
    "oauth_register",
    "oauth_revoke",
    "oauth_rotate",
  ]);
  const allowed = new Set([
    "require_company",
    "lock_team",
    "assistant_enrollable",
    "assistant_usable",
    "oauth_client_name",
    "oauth_mint",
    "oauth_reuse",
    "revoke_assistant",
    "notification_person_lock",
    "notification_limits",
  ]);
  for (const { name, source } of routines.rows.filter(
    (r) => r.exposed || ["oauth_mint", "oauth_reuse"].includes(r.name),
  )) {
    expect(source, name).not.toMatch(/\bexecute\b|\bsession_proofs\b|weft_auth\.sessions/i);
    for (const [, call] of source.matchAll(/weft\.(\w+)\s*\(/gi)) {
      if (
        ["assistant_tokens", "oauth_clients", "oauth_refresh", "notifications"].includes(call ?? "")
      )
        continue;
      expect(allowed.has(call ?? ""), `${name} calls ${call}`).toBe(true);
    }
  }
  for (const pool of [f.runtime, f.assistant, f.business]) {
    await expect(
      withCompany(pool, f.company, (c) => c.query("select * from weft.oauth_grants")),
    ).rejects.toMatchObject({ code: "42501" });
  }
});
