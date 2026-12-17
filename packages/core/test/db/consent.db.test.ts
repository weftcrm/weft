// SPDX-License-Identifier: AGPL-3.0-only
import { createECDH, createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateVAPIDKeys } from "web-push";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import {
  assistantSettings,
  changeAssistants,
  createOAuthBackchannel,
  createOAuthBrowser,
  reviewConsent,
} from "../../src/assistants.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  addContactNote,
  createPerson,
  deliverPendingEffects,
  JOBS_ROLE,
  mailAdapter,
  readNotifications,
  readRecordHistory,
  resetLinkKey,
  setPersonRoles,
  subscribePush,
  totpCode,
  totpStep,
  twoFactorKeys,
  verifyTotpCode,
  withCompany,
} from "../../src/index.ts";
import { registeredAuthorization } from "../../src/oauth.ts";
import { deliverPush } from "../../src/push-worker.ts";
import {
  createTestDatabase,
  openFullSession,
  openPasswordSession,
  type TestDatabase,
} from "../../src/testing.ts";
import { sealTotpSecret } from "../../src/two-factor.ts";

let db: TestDatabase, f: Awaited<ReturnType<typeof assistantFixture>>, client: string;
const issuer = "https://crm.example.test",
  uri = "http://localhost:5566/cb?mode=app",
  resource = issuer + "/mcp";
const random = () => randomBytes(32).toString("base64url");
const edge = random(),
  secret = random(),
  keys = twoFactorKeys(secret),
  seed = randomBytes(20);
const headers = { "x-weft-client-ip": "192.0.2.3", "x-weft-edge-secret": edge };
const verifier = random(),
  challenge = createHash("sha256").update(verifier).digest("base64url");
const session = { actor: async () => f.web, locale: "it" } as const;
const browser = () => createOAuthBrowser({ ...f, issuer, edge, secret });
const back = () => createOAuthBackchannel(f.runtime, f.company, issuer, edge);
const register = (ip: string, name = "Example") =>
  back()(
    new Request(issuer + "/oauth/register", {
      method: "POST",
      headers: { ...headers, "x-weft-client-ip": ip, "content-type": "application/json" },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [uri],
        token_endpoint_auth_method: "none",
      }),
    }),
  );
beforeEach(async () => {
  db = await createTestDatabase();
  f = await assistantFixture(db);
  await f.admin.query("update weft_auth.two_factors set secret=$1 where user_id=$2", [
    sealTotpSecret(keys, f.web.id, seed),
    f.web.id,
  ]);
  const response = await register(headers["x-weft-client-ip"]);
  expect(response.status).toBe(201);
  client = ((await response.json()) as { client_id: string }).client_id;
});
afterEach(async () => {
  await db.drop();
});

const query = () =>
  new URLSearchParams({
    client_id: client,
    redirect_uri: uri,
    resource,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "abc+&%",
    scope: "write",
  });
const start = (q = query(), cookie = "", handle = browser()) =>
  handle(
    new Request(issuer + "/oauth/authorize?" + q, { headers: { ...headers, cookie } }),
    session,
  );
const location = (r: Response) => new URL(r.headers.get("location") ?? issuer);
async function tab(q = query(), jar = "") {
  const response = await start(q, jar);
  expect(response.status).toBe(303);
  const cookie = response.headers.get("set-cookie") ?? "";
  expect(
    /^__Host-weft-oauth-[\w-]{16}=[\w-]+; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/.test(
      cookie,
    ),
  ).toBe(true);
  return {
    rid: location(response).pathname.split("/").pop() ?? "",
    cookie: cookie.split(";")[0] ?? "",
  };
}
type Tab = Awaited<ReturnType<typeof tab>>;
const resume = ({ rid, cookie }: Tab, handle = browser()) =>
  handle(
    new Request(issuer + "/oauth/continue/" + rid, { headers: { ...headers, cookie } }),
    session,
  );
async function page(t: Tab) {
  const response = await resume(t);
  expect(response.status).toBe(303);
  expect(response.headers.get("set-cookie")?.includes("Max-Age=0")).toBe(true);
  const view = await reviewConsent(f.business, f.company, f.web, t.rid);
  if (!view) throw new Error("Missing consent");
  return { ...view, ...t };
}
const code = (offset = 0) => totpCode(seed, totpStep(Date.now()) + offset);
type Form = Awaited<ReturnType<typeof page>>;
const submit = (
  t: Form,
  totp = code(),
  extra: Record<string, string> = {},
  handle = browser(),
  actor = f.web,
) =>
  handle(
    new Request(issuer + "/oauth/consent", {
      method: "POST",
      headers: { ...headers, origin: issuer },
      body: new URLSearchParams({
        nonce: t.nonce,
        rid: t.rid,
        decision: "approve",
        level: "write",
        totp,
        ...extra,
      }),
    }),
    { ...session, actor: async () => actor },
  );
const exchange = (r: Response) =>
  back()(
    new Request(issuer + "/oauth/token", {
      method: "POST",
      headers,
      credentials: "omit",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: location(r).searchParams.get("code") ?? "",
        client_id: client,
        code_verifier: verifier,
        resource,
      }),
    }),
  );
const count = async (table: string) =>
  (await f.admin.query(`select count(*)::int as n from weft.${table}`)).rows[0].n;
const factor = async () =>
  (
    await f.admin.query(
      "select failed_attempts,locked_at is not null as locked from weft_auth.two_factors where user_id=$1",
      [f.web.id],
    )
  ).rows[0];
const signIn = async (value: string) =>
  verifyTotpCode(f.runtime, f.company, keys, {
    userId: f.web.id,
    sessionToken: await openPasswordSession(db, f.web.id),
    code: value,
  });

it("limits IPv6 registrations by network, preserves other budgets and refuses invisible names", async () => {
  for (const name of [
    "A\u202eB",
    "A\u200bB",
    "A\ufe0fB",
    "A\u2028B",
    "A\u2029B",
    "A\u2800B",
    "A\u0338B",
    "\u0421lient",
    "A  B",
    " App",
    "App ",
    "A\u00a0B",
    "A\u0300\u0301\u0302B",
  ]) {
    expect((await register("2001:db8::1", name)).status).toBe(400);
    expect(
      (await f.admin.query("select weft.oauth_client_name($1) as valid", [name])).rows[0].valid,
    ).toBe(false);
  }
  expect((await register("192.0.2.5", "Caffe\u0300")).status).toBe(201);
  expect(
    (await f.admin.query("select name from weft.oauth_clients where name='Caffè'")).rowCount,
  ).toBe(1);
  for (let n = 1; n <= 10; n++) expect((await register(`2001:db8::${n}`)).status).toBe(201);
  expect((await register("2001:0db8:0:0:1234::99")).status).toBe(429);
  expect((await register("2001:db8:0:1::1")).status).toBe(201);
});

it("writes nothing during anonymous load and never redirects to unverified or new destinations", async () => {
  const counts = async () => [
    await count("session_proofs"),
    await count("oauth_requests"),
    await count("oauth_grants"),
    await count("oauth_clients"),
  ];
  const before = await counts();
  const handle = browser();
  const anonymous = { ...session, actor: async () => undefined };
  const results = await Promise.all(
    Array.from({ length: 50 }, () =>
      handle(new Request(issuer + "/oauth/authorize?" + query(), { headers }), anonymous),
    ),
  );
  expect(results.filter((r) => r.status === 303)).toHaveLength(4);
  expect(results.filter((r) => r.status === 429)).toHaveLength(46);
  expect((await start(query(), "", handle)).status).toBe(303);
  for (const [key, value] of Object.entries({
    resource: issuer,
    client_id: randomUUID(),
    redirect_uri: uri + "/x",
    scope: "all",
    code_challenge_method: "plain",
    response_type: "token",
  })) {
    const q = query();
    q.set(key, value);
    expect((await start(q)).status).toBe(400);
  }
  const doubles = query();
  doubles.append("state", "again");
  expect((await start(doubles)).status).toBe(400);
  expect(await counts()).toEqual(before);
  const denied = await page(await tab());
  const refusal = await submit(denied, "", { decision: "deny" });
  expect(refusal.status).toBe(200);
  expect(refusal.headers.has("location")).toBe(false);
  expect((await resume(denied)).status).toBe(400);
});

it("keeps three tabs distinct and refuses swapped cookies, replay, foreign nonces and sessions", async () => {
  const a = await tab(),
    b = await tab(),
    c = await tab();
  expect((await start(query(), [a, b, c].map((t) => t.cookie).join("; "))).status).toBe(429);
  expect((await resume({ ...b, cookie: a.cookie.replace(a.rid, b.rid) })).status).toBe(400);
  const [one, two] = await Promise.all([page(a), page(b)]);
  expect({ name: one.name, origin: one.origin, level: one.level, eligible: one.eligible }).toEqual({
    name: "Example",
    origin: "http://localhost:5566",
    level: "write",
    eligible: true,
  });
  expect((await resume(a)).status).toBe(400);
  expect((await submit(one, code(), { nonce: two.nonce })).status).toBe(400);
  const other = {
    ...f.web,
    credential: { kind: "web" as const, session: await openFullSession(db, f.web.id) },
  };
  expect((await submit(one, code(), {}, browser(), other)).status).toBe(400);
  expect(await factor()).toMatchObject({ failed_attempts: 0 });
  expect(await count("oauth_grants")).toBe(0);
  const approved = await submit(one, code(), { level: "read" });
  expect(location(approved).searchParams.get("state")).toBe("abc+&%");
  expect(location(approved).searchParams.get("iss")).toBe(issuer);
  const token = await exchange(approved);
  expect(token.status).toBe(200);
  expect(token.headers.has("set-cookie")).toBe(false);
  expect(((await token.json()) as { scope: string }).scope).toBe("read");
  expect(
    (await assistantSettings(f.business, f.company, f.web)).connections.some(
      (c) => c.label === "Example" && c.level === "read",
    ),
  ).toBe(true);
  expect(
    (await readNotifications(f.business, f.company, f.web)).rows.some(
      (n) => n.kind === "assistant_connected",
    ),
  ).toBe(true);
  const denied = await submit(two, "", { decision: "deny" });
  expect(location(denied).searchParams.get("error")).toBe("access_denied");
  expect(location(denied).searchParams.get("iss")).toBe(issuer);
  expect(location(denied).searchParams.get("state")).toBe("abc+&%");
  const bad = query();
  bad.set("scope", "all");
  expect(location(await start(bad)).searchParams.get("error")).toBe("invalid_scope");
  bad.set("redirect_uri", uri + "x");
  expect((await start(bad)).status).toBe(400);
});

it("admits one continuation and one code under concurrent load", async () => {
  const t = await tab(),
    handle = browser();
  const results = await Promise.all(Array.from({ length: 30 }, () => resume(t, handle)));
  expect(results.filter((r) => r.status === 303)).toHaveLength(1);
  expect(results.filter((r) => r.status === 429)).toHaveLength(25);
  expect(await count("oauth_requests")).toBe(1);
  const view = await reviewConsent(f.business, f.company, f.web, t.rid);
  if (!view) throw new Error("Missing consent");
  const form = { ...t, ...view };
  const value = code();
  await f.admin.query("begin");
  await f.admin.query("select weft.lock_team($1)", [f.company]);
  const pending = Promise.all(Array.from({ length: 20 }, () => submit(form, value, {}, handle)));
  try {
    await expect
      .poll(
        async () =>
          (
            await f.admin.query(
              "select count(*)::int n from pg_locks where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))",
            )
          ).rows[0].n,
        { timeout: 1000, interval: 10 },
      )
      .toBe(2);
  } finally {
    await f.admin.query("commit");
  }
  const answers = await pending;
  expect(answers.filter((r) => location(r).searchParams.has("code"))).toHaveLength(1);
  expect(answers.filter((r) => r.status === 400)).toHaveLength(1);
  expect(answers.filter((r) => r.status === 429)).toHaveLength(18);
  expect(await count("oauth_grants")).toBe(1);
  expect((await factor()).failed_attempts).toBe(0);
});

it("requires a fresh step in the same transaction, with no direct grant path", async () => {
  const t = await page(await tab());
  const forged = await asViewer(f.business, f.company, f.web, (c) =>
    c.query("select weft.oauth_consent_issue($1,$2,'write',$3,$4,$5,'it') as result", [
      Buffer.from(t.rid, "base64url"),
      t.nonce,
      totpStep(Date.now()),
      randomBytes(32),
      randomBytes(32),
    ]),
  );
  expect(forged.rows[0].result.outcome).toBe("invalid_request");
  for (let i = 1; i <= 5; i++) {
    expect(location(await submit(t, "")).searchParams.get("error")).toBe("wrong_code");
    expect(await factor()).toEqual({ failed_attempts: i, locked: i === 5 });
  }
  expect(location(await submit(t)).searchParams.get("error")).toBe("not_enrollable");
  expect((await signIn(code())).ok).toBe(false);
  expect(await count("oauth_grants")).toBe(0);
});

it("shares the sign-in step in both directions and caps a read request", async () => {
  const q = query();
  q.set("scope", "read");
  const t = await page(await tab(q));
  const first = code();
  expect((await signIn(first)).ok).toBe(true);
  expect(location(await submit(t, first)).searchParams.get("error")).toBe("wrong_code");
  expect((await factor()).failed_attempts).toBe(1);
  const next = code(1);
  const response = await submit(t, next);
  expect(location(response).searchParams.has("code")).toBe(true);
  expect((await factor()).failed_attempts).toBe(0);
  expect((await signIn(next)).ok).toBe(false);
  const pair = await exchange(response);
  expect(((await pair.json()) as { scope: string }).scope).toBe("read");
});

it.each(["end", "password", "expiry"])("refuses a stale page on %s", async (event) => {
  const t = await page(await tab());
  if (event === "end")
    await f.admin.query("delete from weft_auth.sessions where user_id=$1", [f.web.id]);
  if (event === "password")
    await f.admin.query(
      "update weft_auth.users set credential_version=credential_version+1 where id=$1",
      [f.web.id],
    );
  if (event === "expiry") await f.admin.query("update weft.oauth_requests set expires=now()");
  expect([400, 403]).toContain((await submit(t)).status);
  expect(await count("oauth_grants")).toBe(0);
  if (event === "expiry") {
    await withCompany(db.pool(JOBS_ROLE), f.company, (c) =>
      c.query("select weft.sweep_assistants()"),
    );
    expect(await count("oauth_requests")).toBe(0);
  }
});

it("revokes pending codes on role loss even if the owner turns the role back on", async () => {
  const t = await page(await tab());
  const approved = await submit(t);
  const role = (await assistantSettings(f.business, f.company, f.web)).roles.find(
    (r) => r.readyKey === "owner",
  );
  if (!role) throw new Error("Missing owner");
  for (const enabled of [false, true])
    await changeAssistants(f.business, f.company, f.web, { role: role.id, enabled });
  expect((await exchange(approved)).status).toBe(400);
  expect(
    (await f.admin.query("select state from weft.assistant_connections where label='Example'"))
      .rows[0].state,
  ).toBe("revoked");
});

function keyResponse(fields: Record<string, string>, actor = f.web) {
  return browser()(
    new Request(issuer + "/oauth/keys", {
      method: "POST",
      headers: { ...headers, origin: issuer },
      body: new URLSearchParams(fields),
    }),
    { ...session, actor: async () => actor },
  );
}
async function keyPost(fields: Record<string, string>, actor = f.web) {
  const response = await keyResponse(fields, actor);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return (await response.json()) as { nonce?: string; outcome?: string; token?: string };
}

async function keyForm(actor = f.web) {
  const { nonce } = await keyPost({ action: "open" }, actor);
  if (!nonce) throw new Error("Missing key form");
  return nonce;
}

const keyIssue = (nonce: string, fields: Record<string, string> = {}, actor = f.web) =>
  keyPost(
    {
      action: "issue",
      name: "Notebook",
      level: "write",
      days: "30",
      totp: code(),
      nonce,
      ...fields,
    },
    actor,
  );

const keyCount = async () =>
  (await f.admin.query("select id from weft.assistant_connections where kind='key'")).rowCount;

it("binds key forms to purpose, session, lifetime and a fresh code", async () => {
  const t = await page(await tab());
  const nonce = await keyForm();
  const other = {
    ...f.web,
    credential: { kind: "web" as const, session: await openFullSession(db, f.web.id) },
  };
  expect((await keyIssue(t.nonce)).outcome).toBe("invalid_request");
  expect((await submit(t, code(), { nonce })).status).toBe(400);
  expect((await keyIssue(nonce, {}, other)).outcome).toBe("invalid_request");
  for (const days of ["0", "31", "1.5"])
    expect((await keyIssue(nonce, { days })).outcome).toBe("invalid_request");
  expect((await keyIssue(nonce, { name: "Bad\u202eName" })).outcome).toBe("invalid_name");
  const forged = await asViewer(f.business, f.company, f.web, (c) =>
    c.query("select weft.assistant_key_issue($1,'Notebook','write',30,$2,$3,$4,'it') as answer", [
      nonce,
      totpStep(Date.now()),
      randomBytes(32),
      randomBytes(32),
    ]),
  );
  expect(forged.rows[0].answer).toBe("invalid_request");
  await f.admin.query("update weft.assistant_key_forms set expires=now()");
  expect((await keyIssue(nonce)).outcome).toBe("invalid_request");
  await withCompany(db.pool(JOBS_ROLE), f.company, (c) =>
    c.query("select weft.sweep_assistants()"),
  );
  expect(await count("assistant_key_forms")).toBe(0);
  expect((await factor()).failed_attempts).toBe(0);
  expect(await keyCount()).toBe(0);
});

it("commits bad key codes and shares sign-in and consent replay protection", async () => {
  const nonce = await keyForm();
  const t = await page(await tab());
  const used = code();
  expect((await signIn(used)).ok).toBe(true);
  const wrong = ["100001", "100002", "100003", "100004", "100005"].find(
    (value) => ![code(-1), code(), code(1), code(2)].includes(value),
  );
  for (const totp of ["", used, wrong ?? "invalid"]) {
    // Even a missing or previously used code spends the shared budget.
    expect((await keyIssue(nonce, { totp })).outcome).toBe("wrong_code");
  }
  expect((await factor()).failed_attempts).toBe(3);
  expect(await keyCount()).toBe(0);
  expect(await count("assistant_tokens")).toBe(1);
  const next = code(1);
  expect((await keyIssue(nonce, { totp: next })).outcome).toBe("issued");
  expect((await factor()).failed_attempts).toBe(0);
  expect(location(await submit(t, next)).searchParams.get("error")).toBe("wrong_code");
  expect((await signIn(next)).ok).toBe(false);
});

it.each(["company", "role", "lockout"])(
  "rechecks OAuth eligibility on key issue after %s changes",
  async (event) => {
    const nonce = await keyForm();
    const tabView = await page(await tab());
    if (event === "company")
      await changeAssistants(f.business, f.company, f.web, { role: null, enabled: false });
    if (event === "role") await f.admin.query("update weft.roles set assistants_allowed=false");
    if (event === "lockout")
      await f.admin.query("update weft_auth.two_factors set locked_at=now()");
    expect((await reviewConsent(f.business, f.company, f.web, tabView.rid))?.eligible).toBe(false);
    expect((await keyPost({ action: "open" })).outcome).toBe("not_enrollable");
    expect((await keyIssue(nonce)).outcome).toBe("not_enrollable");
    expect(await keyCount()).toBe(0);
    if (event !== "lockout") expect(await count("assistant_key_forms")).toBe(0);
  },
);

it("releases a cancelled form only for its own session and distinguishes the quota", async () => {
  const nonce = await keyForm();
  const other = {
    ...f.web,
    credential: { kind: "web" as const, session: await openFullSession(db, f.web.id) },
  };
  for (let i = 1; i < 10; i++) await keyForm();
  await keyPost({ action: "cancel", nonce }, other);
  expect((await keyPost({ action: "open" })).outcome).toBe("limit");
  expect((await keyPost({ action: "cancel", nonce })).outcome).toBe("cancelled");
  expect((await keyIssue(nonce)).outcome).toBe("invalid_request");
  await keyForm();
  expect(await count("assistant_key_forms")).toBe(10);
});

it("refuses key and consent submissions after deactivation", async () => {
  const nonce = await keyForm();
  const t = await page(await tab());
  await f.admin.query("update weft_auth.users set deactivated_at=now() where id=$1", [f.web.id]);
  expect((await keyResponse({ action: "open" })).status).toBe(403);
  expect(
    (
      await keyResponse({
        action: "issue",
        nonce,
        name: "Notebook",
        level: "read",
        days: "1",
        totp: code(),
      })
    ).status,
  ).toBe(403);
  expect((await submit(t)).status).toBe(403);
  expect(await keyCount()).toBe(0);
  expect(await count("oauth_grants")).toBe(0);
});

it("requires an enrolled authenticator even when an allowed role permits password-only sessions", async () => {
  const { company, business, web } = f;
  const person = await createPerson(
    business,
    company,
    web,
    { name: "Member", email: "member@example.test" },
    async () => "fixture",
  );
  const role = (await assistantSettings(business, company, web)).roles.find(
    (r) => r.readyKey === "sales",
  );
  if (!role) throw new Error("Missing role");
  await changeAssistants(business, company, web, { role: role.id, enabled: true });
  await setPersonRoles(business, company, web, person, [role.id]);
  f.web = {
    kind: "user",
    id: person,
    credential: { kind: "web", session: await openPasswordSession(db, person) },
  };
  const t = await page(await tab());
  expect(t.eligible).toBe(false);
  expect(location(await submit(t)).searchParams.get("error")).toBe("not_enrollable");
  expect((await keyPost({ action: "open" })).outcome).toBe("not_enrollable");
  expect(await keyCount()).toBe(0);
});

it("locks the factor after five failed key submissions and invalidates an existing key", async () => {
  const { token } = await keyIssue(await keyForm());
  if (!token) throw new Error("Missing key");
  const actor = { kind: "user", id: f.web.id, credential: { kind: "assistant", token } } as const;
  const read = () => readRecordHistory(f.assistant, f.company, actor, "contact", f.contact);
  expect((await read())?.rows.length).toBeGreaterThan(0);
  const nonce = await keyForm();
  for (let i = 1; i <= 5; i++) {
    expect((await keyIssue(nonce, { totp: "" })).outcome).toBe("wrong_code");
    expect(await factor()).toEqual({ failed_attempts: i, locked: i === 5 });
  }
  expect((await keyIssue(nonce, { totp: code(1) })).outcome).toBe("not_enrollable");
  expect(await keyCount()).toBe(1);
  await expect(read()).rejects.toMatchObject({ code: "42501" });
});

it("issues a live key once, announces it and keeps its History name after disconnect", async () => {
  const nonce = await keyForm();
  const results = await Promise.all([keyIssue(nonce), keyIssue(nonce)]);
  expect(results.map((r) => r.outcome).sort()).toEqual(["invalid_request", "issued"]);
  expect(results.filter((r) => r.token).length).toBe(1);
  const token = results.find((r) => r.token)?.token;
  if (!token || !/^wfk_[\w-]{43}$/.test(token)) throw new Error("Missing personal key");
  const view = await assistantSettings(f.business, f.company, f.web);
  const key = view.connections.find((c) => c.kind === "key");
  if (!key) throw new Error("Missing key in Settings");
  expect(JSON.stringify(view).includes(token)).toBe(false);
  expect(key).toMatchObject({
    label: "Notebook",
    origin: null,
    level: "write",
    expiresAt: expect.any(String),
  });
  const stored = await f.admin.query(
    `select t.token_hash=$1 as hashed,
      t.expires_at=c.expires_at and c.expires_at-c.consented_at=interval '720 hours' as bounded
      from weft.assistant_tokens t join weft.assistant_connections c on t.connection=c.id where c.kind='key'`,
    [createHash("sha256").update(token).digest()],
  );
  expect(stored.rows).toEqual([{ hashed: true, bounded: true }]);
  const notices = await readNotifications(f.business, f.company, f.web);
  expect(notices.rows.filter((n) => n.kind === "assistant_connected")).toMatchObject([
    { app: "Notebook", origin: null, assistantKind: "key", actorName: "Demo Owner" },
  ]);
  expect(await count("notification_emails")).toBe(1);
  const actor = { kind: "user", id: f.web.id, credential: { kind: "assistant", token } } as const;
  await addContactNote(f.assistant, f.company, actor, f.contact, "Test");
  await changeAssistants(f.business, f.company, f.web, { disconnect: key.id });
  expect(await count("assistant_tokens")).toBe(1);
  await expect(
    readRecordHistory(f.assistant, f.company, actor, "contact", f.contact),
  ).rejects.toMatchObject({ code: "42501" });
  const history = await readRecordHistory(f.business, f.company, f.web, "contact", f.contact);
  expect(history?.rows[0]).toMatchObject({
    assistantLabel: "Notebook",
    assistantKind: "key",
    actorName: "Demo Owner",
  });
});

it("lets only the owner see and disconnect another person's apps", async () => {
  const { company, business, web, admin } = f;
  const person = await createPerson(
    business,
    company,
    web,
    { name: "Example", email: "member@example.test" },
    async () => "fixture",
  );
  const role = (await assistantSettings(business, company, web)).roles.find(
    (r) => r.readyKey === "sales",
  );
  if (!role) throw new Error("Missing role");
  await changeAssistants(business, company, web, { role: role.id, enabled: true });
  await setPersonRoles(business, company, web, person, [role.id]);
  const member = {
    id: person,
    kind: "user",
    credential: { kind: "web", session: await openFullSession(db, person) },
  } as const;
  await admin.query("update weft_auth.two_factors set secret=$1 where user_id=$2", [
    sealTotpSecret(keys, person, seed),
    person,
  ]);
  const grant = await fixtureCredential(admin, company, person);
  const view = await assistantSettings(business, company, member);
  expect(view.roles).toEqual([]);
  expect(view.connections.map((c) => c.id)).toEqual([grant.connection]);
  expect((await assistantSettings(business, company, web)).connections).toHaveLength(2);
  await expect(
    changeAssistants(business, company, member, { disconnect: f.connection }),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    changeAssistants(business, company, member, { role: null, enabled: false }),
  ).rejects.toMatchObject({ code: "42501" });
  const issued = await keyIssue(await keyForm(member), { level: "read", days: "1" }, member);
  if (!issued.token) throw new Error("Missing member key");
  const key = (await assistantSettings(business, company, web)).connections.find(
    (c) => c.kind === "key",
  );
  if (!key) throw new Error("Missing key in owner view");
  expect(key.person).toBe(person);
  expect(key.level).toBe("read");
  await changeAssistants(business, company, web, { disconnect: key.id });
  expect((await assistantSettings(business, company, member)).connections.map((c) => c.id)).toEqual(
    [grant.connection],
  );
  await changeAssistants(business, company, web, { disconnect: grant.connection });
  expect((await assistantSettings(business, company, member)).connections).toHaveLength(0);
  await changeAssistants(business, company, web, { role: null, enabled: false });
  expect((await assistantSettings(business, company, web)).connections).toHaveLength(0);
});

it("commits sign-in lockout while consent waits and refuses the queued approval", async () => {
  const t = await page(await tab());
  await f.admin.query("update weft_auth.two_factors set failed_attempts=4 where user_id=$1", [
    f.web.id,
  ]);
  await f.admin.query("begin");
  await f.admin.query("select weft.lock_team($1)", [f.company]);
  const waiting = submit(t);
  try {
    await expect
      .poll(
        async () =>
          (
            await f.admin.query(
              "select count(*)::int n from pg_locks where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))",
            )
          ).rows[0].n,
        { timeout: 1000, interval: 10 },
      )
      .toBe(1);
    expect(await signIn("invalid")).toMatchObject({ ok: false, reason: "locked" });
  } finally {
    await f.admin.query("commit");
  }
  expect(location(await waiting).searchParams.get("error")).toBe("not_enrollable");
  expect(await count("oauth_grants")).toBe(0);
});

it("consumes a correct step on policy refusal without issuing a grant", async () => {
  const t = await page(await tab());
  await changeAssistants(f.business, f.company, f.web, { role: null, enabled: false });
  const value = code();
  expect(location(await submit(t, value)).searchParams.get("error")).toBe("not_enrollable");
  expect((await signIn(value)).ok).toBe(false);
  expect((await submit(t, code(1))).status).toBe(400);
  expect(await count("oauth_grants")).toBe(0);
});

it("does not spend a TOTP attempt for a foreign origin or a duplicate field", async () => {
  const t = await page(await tab());
  for (const origin of ["https://app.example.test", issuer]) {
    const body = new URLSearchParams({
      decision: "approve",
      level: "write",
      totp: "invalid",
      rid: t.rid,
      nonce: t.nonce,
    });
    if (origin === issuer) body.append("nonce", t.nonce);
    const response = await browser()(
      new Request(issuer + "/oauth/consent", {
        method: "POST",
        body,
        headers: { ...headers, origin },
      }),
      session,
    );
    expect(response.status).toBe(origin === issuer ? 400 : 403);
  }
  expect((await factor()).failed_attempts).toBe(0);
});

it("checks a continuation before sign-in and resumes the second factor without spending it", async () => {
  const t = await tab();
  const request = () =>
    new Request(issuer + "/oauth/continue/" + t.rid, { headers: { ...headers, cookie: t.cookie } });
  const handle = browser();
  const login = await handle(request(), { ...session, actor: async () => undefined });
  expect(location(login).pathname).toBe("/sign-in");
  expect(location(login).searchParams.get("connect") === t.rid).toBe(true);
  const second = await handle(request(), { ...session, actor: async () => "restricted" });
  expect(second.status).toBe(303);
  expect(location(second).pathname).toBe("/two-factor");
  expect(location(second).searchParams.get("connect") === t.rid).toBe(true);
  expect(await count("oauth_requests")).toBe(0);
  expect((await resume(t, handle)).status).toBe(303);
});

it("notifies on activation and retains the approved name on writes", async () => {
  await subscribePush(f.business, f.company, f.web, {
    label: "Phone",
    locale: "en",
    endpoint: "https://web.push.apple.com/" + randomUUID(),
    p256dh: createECDH("prime256v1").generateKeys("base64url"),
    auth: randomBytes(16).toString("base64url"),
  });
  const approval = await submit(await page(await tab()));
  expect(await count("push_queue")).toBe(0);
  const response = await exchange(approval);
  expect(response.status).toBe(200);
  const { access_token } = (await response.json()) as { access_token: string };
  await f.admin.query("update weft.oauth_clients set name='Changed' where id=$1", [client]);
  const notice = (await readNotifications(f.business, f.company, f.web)).rows.find(
    (n) => n.kind === "assistant_connected",
  );
  expect(notice).toMatchObject({ app: "Example", origin: "http://localhost:5566" });
  const jobs = db.pool(JOBS_ROLE);
  const mail = vi.fn(async () => randomUUID());
  await deliverPendingEffects(
    jobs,
    f.company,
    mailAdapter(
      { allowList: ["owner@example.test"] },
      { send: mail },
      resetLinkKey(randomBytes(32).toString("hex")),
      { appUrl: issuer },
    ),
  );
  expect(mail).toHaveBeenCalledWith(
    expect.objectContaining({
      subject: "Un nuovo assistente è stato collegato al tuo account",
      text: expect.stringContaining(
        `Example (http://localhost:5566)\n\n${issuer}/settings#settings-assistants`,
      ),
    }),
    expect.anything(),
  );
  const post = vi.fn(async () => 201);
  await deliverPush(
    jobs,
    f.company,
    { subject: issuer, ...generateVAPIDKeys() },
    { resolve: async () => ["2606:4700:4700::1111"], post },
  );
  expect(post).toHaveBeenCalledTimes(1);
  await addContactNote(
    f.assistant,
    f.company,
    { kind: "user", id: f.web.id, credential: { kind: "assistant", token: access_token } },
    f.contact,
    "Fixture",
  );
  const history = await readRecordHistory(f.business, f.company, f.web, "contact", f.contact);
  expect(history?.rows[0]?.assistantLabel).toBe("Example");
});

it("reserves authorization capacity for a signed-in person during a multi-network burst", async () => {
  const handle = browser();
  const anonymous = { ...session, actor: async () => undefined };
  const traffic = await Promise.all(
    Array.from({ length: 32 }, (_, i) =>
      handle(
        new Request(issuer + "/oauth/authorize?" + query(), {
          headers: { ...headers, "x-weft-client-ip": `192.0.2.${i + 10}` },
        }),
        anonymous,
      ),
    ),
  );
  expect(traffic.some((r) => r.status === 429)).toBe(true);
  expect((await start(query(), "", handle)).status).toBe(303);
  expect(await count("oauth_requests")).toBe(0);
});

it("limits unexpired request rows across concurrent sessions of one person", async () => {
  const other = {
    ...session,
    actor: async () => ({
      ...f.web,
      credential: { kind: "web" as const, session: await openFullSession(db, f.web.id) },
    }),
  };
  const tabs = await Promise.all(Array.from({ length: 14 }, () => tab()));
  const results = await Promise.all(
    tabs.map(({ rid, cookie }, i) =>
      browser()(
        new Request(issuer + "/oauth/continue/" + rid, { headers: { ...headers, cookie } }),
        i % 2 === 0 ? session : other,
      ),
    ),
  );
  expect(results.filter((r) => r.status === 303)).toHaveLength(10);
  expect(results.filter((r) => r.status === 429)).toHaveLength(4);
  expect(await count("oauth_requests")).toBe(10);
  await f.admin.query("update weft.oauth_requests set expires=now()");
  expect((await resume(await tab())).status).toBe(303);
});

it("keeps authenticated approvals available during anonymous stalled and refused posts", async () => {
  const form = await page(await tab());
  const handle = browser();
  const anonymous = { ...session, actor: vi.fn(async () => undefined) };
  const junk = (i: number, origin: string) =>
    new Request(issuer + "/oauth/consent", {
      method: "POST",
      headers: {
        ...headers,
        "x-weft-client-ip": `192.0.2.${1 + (i % 2)}`,
        origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("rid="));
        },
      }),
      duplex: "half",
    });
  const refused = await Promise.all(
    Array.from({ length: 10 }, (_, i) => handle(junk(i, "https://other.example.test"), anonymous)),
  );
  expect(refused.every((r) => r.status === 403)).toBe(true);
  expect(anonymous.actor).not.toHaveBeenCalled();
  const stalled = await Promise.all(
    Array.from({ length: 8 }, (_, i) => handle(junk(i, issuer), anonymous)),
  );
  expect(stalled.every((r) => r.status === 403)).toBe(true);
  expect(location(await submit(form, code(), {}, handle)).searchParams.has("code")).toBe(true);
});

it("bounds form bytes, body time and concurrent uploads by network before spending approval slots", async () => {
  const form = await page(await tab());
  const handle = browser();
  const post = (body: ReadableStream | string, ip: string, size?: string) =>
    handle(
      new Request(issuer + "/oauth/consent", {
        method: "POST",
        headers: {
          ...headers,
          "x-weft-client-ip": ip,
          origin: issuer,
          "content-type": "application/x-www-form-urlencoded",
          ...(size ? { "content-length": size } : {}),
        },
        body,
        duplex: "half",
      }),
      session,
    );
  expect((await post(new ReadableStream(), "192.0.2.7", "4097")).status).toBe(413);
  expect((await post("x".repeat(4097), "192.0.2.7")).status).toBe(413);
  const cancel = vi.fn();
  const blocked = Array.from({ length: 2 }, (_, i) =>
    post(new ReadableStream({ cancel }), "2001:db8:" + (i + 1) + "::1"),
  );
  expect((await post("foo", "2001:db8:3::9")).status).toBe(429);
  expect((await Promise.all(blocked)).every((r) => r.status === 408)).toBe(true);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(location(await submit(form, code(), {}, handle)).searchParams.has("code")).toBe(true);
});

it("rejects unknown anonymous authorization pairs without writing a browser request", async () => {
  const match = (form: URLSearchParams) =>
    registeredAuthorization(f.runtime, f.company, "?" + form);
  expect(await match(query())).toBe(true);
  for (const [key, value] of [
    ["client_id", randomUUID()],
    ["redirect_uri", uri + "x"],
  ] as const) {
    const bad = query();
    bad.set(key, value);
    expect(await match(bad)).toBe(false);
  }
  const duplicate = query();
  duplicate.append("client_id", client);
  expect(await match(duplicate)).toBe(false);
  expect((await f.admin.query("select count(*) from weft.oauth_requests")).rows[0].count).toBe("0");
});
