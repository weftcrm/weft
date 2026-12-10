// SPDX-License-Identifier: AGPL-3.0-only
// The first owner end to end, against a real database (slice S06): the setup
// page creates Marco with the install code and signs him in; his session has no
// second factor yet, so it reaches the enrolment page and sign-out and nothing
// else; Better Auth's routes are closed unless listed; the setup page is gone
// once used.
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  createPool,
  isCompanySetUp,
  issueInstallCode,
  RUNTIME_ROLE,
  recordInstallation,
  withCompany,
} from "@weft/core";
import { createTestDatabase, type TestDatabase } from "@weft/core/testing";
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GET as authGet,
  OPTIONS as authOptions,
  POST as authPost,
} from "../../app/api/auth/[...all]/route";
import { setUpOwner } from "../../app/setup/actions";
import SetupPage from "../../app/setup/page";
import { POST as signOut } from "../../app/sign-out/route";
import TwoFactorPage from "../../app/two-factor/page";
import { authSettings, createAuth } from "../../lib/auth";
import { closeRuntimePool } from "../../lib/database";
import { EDGE_HEADER } from "../../lib/edge";
import { readSession } from "../../lib/visitor";
import { proxy } from "../../proxy";
import { fakeRequest, resetFakeRequest } from "../fake-request";
import { expectEnds, expectHolds, expectMatches, expectNone } from "../secret-matchers";

vi.mock("next/headers", () => import("../fake-request"));
// The setup page's password hash (scrypt, deliberately slow), watched: a request
// without a usable code must never reach it.
vi.mock("better-auth/crypto", async (original) => {
  const crypto = await original<typeof import("better-auth/crypto")>();
  return { ...crypto, hashPassword: vi.fn(crypto.hashPassword) };
});

const BASE = "http://127.0.0.1:3100";
const PASSWORD = "una password lunga per Marco";
const EMAIL = "marco@bottega-esempio.example";

let database: TestDatabase;
let admin: pg.Client;
let company: string;
/** The install code that created the owner, kept to try it again once spent. */
let spentCode = "";
const saved = {
  url: process.env.WEFT_DATABASE_URL,
  company: process.env.WEFT_COMPANY_ID,
  secret: process.env.WEFT_AUTH_SECRET,
  base: process.env.WEFT_BASE_URL,
};

const query = (values: Record<string, string> = {}) => ({ searchParams: Promise.resolve(values) });

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

/** A request to Better Auth's routes, as a browser on Weft's own pages sends it. */
function authRequest(method: string, path: string, cookie?: string, body?: unknown): Request {
  const headers = new Headers({ origin: BASE });
  if (cookie !== undefined) headers.set("cookie", cookie);
  if (body !== undefined) headers.set("content-type", "application/json");
  return new Request(`${BASE}/api/auth${path}`, {
    method,
    headers,
    body: body === undefined ? null : JSON.stringify(body),
  });
}

/** The header the edge adds, when the test has set one (S12); none otherwise. */
function edgeHeaders(): Record<string, string> {
  const secret = process.env.WEFT_EDGE_SECRET;
  return secret === undefined ? {} : { [EDGE_HEADER]: secret };
}

async function callAuth(request: Request): Promise<Response> {
  return request.method === "GET" ? authGet(request) : authPost(request);
}

/** The session cookie a response sets, as the browser sends it back. */
function sessionCookie(response: Response, name = "weft.session_token"): string | undefined {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";")[0] ?? "";
    if (pair.startsWith(`${name}=`) && pair !== `${name}=`) return pair;
  }
  return undefined;
}

/** The install codes of the company, as the database holds them. */
async function installCodes() {
  const result = await admin.query<{ used: boolean; revoked: boolean }>(
    `select used_at is not null as used, revoked_at is not null as revoked
       from weft.install_codes where company_id = $1 order by created_at`,
    [company],
  );
  return result.rows;
}

/**
 * The same cookie written the ways a browser or a client may send it. Better
 * Auth's parser (better-call) trims names and values, strips quotes and decodes
 * the value; the access check must see a session in every one Better Auth does.
 */
function cookieVariants(cookie: string): string[] {
  const at = cookie.indexOf("=");
  const name = cookie.slice(0, at);
  const value = cookie.slice(at + 1);
  return [
    cookie,
    `weft_locale=it; ${cookie}`,
    `${cookie}; weft_locale=it`,
    `weft_locale=it;${cookie}`,
    ` ${name} = ${value} `,
    `${name}="${value}"`,
    `${name}=${decodeURIComponent(value)}`,
    `${name}=${encodeURIComponent(decodeURIComponent(value))}`,
    `other=1; ${name}=${value}; other=2`,
  ];
}

/**
 * Every variant of `cookie` that carries a session for Better Auth gets 403 on
 * pages, on server actions and on a sign-in route a restricted session may not
 * use; every variant that does not is anonymous everywhere. Returns how many
 * carried the session.
 */
async function expectRestrictedEverywhere(cookie: string, base: string): Promise<number> {
  // Better Auth itself, without the app's shortcut for requests with no session cookie.
  const betterAuth = createAuth(createPoolOnce(), authSettings());
  let carried = 0;
  // A variant carries the session token: the labels name it by its place only.
  for (const [at, variant] of cookieVariants(cookie).entries()) {
    const session = await betterAuth.api.getSession({ headers: new Headers({ cookie: variant }) });
    const ours = await readSession(new Headers({ cookie: variant }));
    // Ours carries what the database says the session is now (S11) as well.
    const { standing, ...read } = ours ?? { standing: undefined };
    expect(
      isDeepStrictEqual(ours === null ? null : read, session),
      `variant ${at}: the same session as Better Auth`,
    ).toBe(true);
    expect(
      standing === (session === null ? undefined : "restricted"),
      `variant ${at}: standing`,
    ).toBe(true);
    // No session is an anonymous visitor: sent to sign in, and refused any action (S12).
    if (session !== null) carried++;
    const headers = { cookie: variant, ...edgeHeaders() };
    const page = await proxy(new NextRequest(`${base}/contacts`, { headers }));
    expect(page === undefined ? "allow" : page.status, `page, variant ${at}`).toBe(
      session === null ? 303 : 403,
    );
    const action = await proxy(
      new NextRequest(`${base}/settings`, {
        method: "POST",
        headers: { ...headers, "next-action": "7f00" },
      }),
    );
    expect(action === undefined ? "allow" : action.status, `action, variant ${at}`).toBe(403);
    const route = await callAuth(
      new Request(`${base}/api/auth/get-session`, { headers: { ...headers, origin: base } }),
    );
    expect(route.status, `get-session, variant ${at}`).toBe(session === null ? 200 : 403);
  }
  return carried;
}

async function signIn(password = PASSWORD): Promise<Response> {
  return callAuth(authRequest("POST", "/sign-in/email", undefined, { email: EMAIL, password }));
}

/** What the proxy answers: "allow", or the status it refuses with. */
async function proxied(method: string, path: string, headers: Record<string, string> = {}) {
  const response = await proxy(new NextRequest(`${BASE}${path}`, { method, headers }));
  return response === undefined ? "allow" : response.status;
}

beforeAll(async () => {
  database = await createTestDatabase();
  admin = await database.connect("admin");
  await closeRuntimePool();
  process.env.WEFT_DATABASE_URL = database.urlFor(RUNTIME_ROLE);
  process.env.WEFT_AUTH_SECRET = randomBytes(32).toString("hex");
  process.env.WEFT_BASE_URL = BASE;
  // Fixture: the fictional company "Bottega Esempio", installed by the installer.
  company = randomUUID();
  process.env.WEFT_COMPANY_ID = company;
  const setup = createPool(database.urlFor(RUNTIME_ROLE));
  try {
    await withCompany(setup, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
    await recordInstallation(setup, company);
  } finally {
    await setup.end();
  }
});

afterAll(async () => {
  await closeRuntimePool();
  for (const [name, value] of [
    ["WEFT_DATABASE_URL", saved.url],
    ["WEFT_COMPANY_ID", saved.company],
    ["WEFT_AUTH_SECRET", saved.secret],
    ["WEFT_BASE_URL", saved.base],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
});

beforeEach(() => resetFakeRequest());

// The tests run in order: the first creates the owner the others sign in as.
describe("first owner on the web", () => {
  it("keeps the install code, and creates nobody, when the owner could not sign in or the code is fake", async () => {
    const pool = createPool(database.urlFor(RUNTIME_ROLE));
    let code: string;
    try {
      code = await issueInstallCode(pool, company);
    } finally {
      await pool.end();
    }
    const fields = {
      code,
      name: "Marco",
      email: EMAIL,
      password: PASSWORD,
      confirm: PASSWORD,
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const names = ["WEFT_AUTH_SECRET", "WEFT_BASE_URL", "BETTER_AUTH_TELEMETRY"] as const;
    const env = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const restore = () => {
      for (const name of names) {
        const value = env[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    try {
      // An address Better Auth would refuse at sign-in.
      for (const email of [
        "marco@bottega_esempio.example",
        "marco..rossi@bottega-esempio.example",
      ]) {
        await expectEnds(
          setUpOwner(form({ ...fields, email })),
          { redirect: "/setup?error=email" },
          email,
        );
      }
      // Sign-in not configured, or configured to send telemetry.
      for (const change of [
        { WEFT_AUTH_SECRET: undefined },
        { WEFT_BASE_URL: undefined },
        { BETTER_AUTH_TELEMETRY: "1" },
      ]) {
        for (const [name, value] of Object.entries(change)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        await expectEnds(
          setUpOwner(form(fields)),
          { redirect: "/setup?error=unavailable" },
          JSON.stringify(change),
        );
        restore();
      }
      // A fake code: refused before the password is hashed.
      await expectEnds(setUpOwner(form({ ...fields, code: "ABCDE-FGHJK-MNPQR-STVWX-Z0123" })), {
        redirect: "/setup?error=code",
      });
    } finally {
      restore();
      errors.mockRestore();
    }
    expect(hashPassword).not.toHaveBeenCalled();
    expect((await admin.query("select 1 from weft_auth.users")).rowCount).toBe(0);
    expect(await installCodes()).toEqual([{ used: false, revoked: false }]);
    expect(await isCompanySetUp(createPoolOnce(), company)).toBe(false);
  });

  it("is created on the setup page with the install code, and lands on the enrolment page signed in", async () => {
    const setup = renderToStaticMarkup(await SetupPage(query()));
    expect(setup).toContain('<h1 class="room__title">Set up Weft</h1>');
    resetFakeRequest({ cookie: "it" });
    expect(renderToStaticMarkup(await SetupPage(query({ error: "code" })))).toContain(
      "Il codice di installazione non è valido",
    );

    const pool = createPool(database.urlFor(RUNTIME_ROLE));
    let code: string;
    try {
      code = await issueInstallCode(pool, company);
    } finally {
      await pool.end();
    }
    spentCode = code;
    const fields = {
      code: code.toLowerCase(),
      name: "Marco",
      email: " Marco@Bottega-Esempio.example",
      password: PASSWORD,
      confirm: PASSWORD,
    };
    // A wrong confirmation comes back with the reason only.
    await expectEnds(setUpOwner(form({ ...fields, confirm: "altro" })), {
      redirect: "/setup?error=confirm",
    });
    resetFakeRequest();
    await expectEnds(setUpOwner(form(fields)), { redirect: "/two-factor" });
    expect(hashPassword).toHaveBeenCalledTimes(1);
    // Signed in: Better Auth opened a session for Marco. (Next.js receives its
    // cookie through Better Auth's nextCookies plugin, which only a real request
    // reaches: the browser test follows it to the enrolment page.)
    const sessions = await admin.query(
      `select 1 from weft_auth.sessions s join weft_auth.users u on u.id = s.user_id
        where u.email = $1 and s.expires_at > now()`,
      [EMAIL],
    );
    expect(sessions.rowCount).toBe(1);

    // The password is stored only as Better Auth's hash.
    const stored = await admin.query<{ password: string }>(
      `select a.password from weft_auth.accounts a join weft_auth.users u on u.id = a.user_id
        where u.email = $1`,
      [EMAIL],
    );
    expect(stored.rows).toHaveLength(1);
    expect(
      (stored.rows[0]?.password ?? "").includes(PASSWORD),
      "the stored password holds the password in clear",
    ).toBe(false);

    // The enrolment page, as Marco's browser opens it once signed in.
    resetFakeRequest();
    fakeRequest.headers.set("cookie", sessionCookie(await signIn()) as string);
    const enrolment = renderToStaticMarkup(await TwoFactorPage(query()));
    // The page holds the key and the ticket of an offer.
    expectHolds(enrolment, '<h1 class="room__title">Two-step sign-in</h1>');
    expectHolds(enrolment, `Signed in as Marco (${EMAIL}).`);
    expectHolds(enrolment, '<form class="form" action="/two-factor/enrol" method="post">');
    expectHolds(enrolment, '<form class="form" action="/sign-out" method="post">');
  });

  it("closes the setup page, and the code, once the owner exists", async () => {
    expect(await isCompanySetUp(createPoolOnce(), company)).toBe(true);
    await expectEnds(SetupPage(query()), { notFound: true });
    // Posting the form again creates nobody.
    const before = await admin.query("select id from weft_auth.users");
    await expectEnds(
      setUpOwner(
        form({
          code: "ABCDE-FGHJK-MNPQR-STVWX-Z0123",
          name: "Giulia",
          email: "giulia@bottega-esempio.example",
          password: PASSWORD,
          confirm: PASSWORD,
        }),
      ),
      { redirect: "/setup?error=code" },
    );
    expect((await admin.query("select id from weft_auth.users")).rows).toEqual(before.rows);
    // Nor does the spent code itself: refused before the password is hashed.
    vi.mocked(hashPassword).mockClear();
    await expectEnds(
      setUpOwner(
        form({
          code: spentCode,
          name: "Giulia",
          email: "giulia@bottega-esempio.example",
          password: PASSWORD,
          confirm: PASSWORD,
        }),
      ),
      { redirect: "/setup?error=code" },
    );
    expect((await admin.query("select id from weft_auth.users")).rows).toEqual(before.rows);
    expect(hashPassword).not.toHaveBeenCalled();
  });

  it("signs in with the password only, and has no route to sign up", async () => {
    const wrong = await signIn("una password sbagliata");
    expect(wrong.status).toBe(401);
    expectNone(sessionCookie(wrong), "no session cookie");

    const signUp = await callAuth(
      authRequest("POST", "/sign-up/email", undefined, {
        name: "Paolo",
        email: "paolo@bottega-esempio.example",
        password: PASSWORD,
      }),
    );
    expect(signUp.status).toBe(404);
    for (const path of ["/request-password-reset", "/list-sessions", "/ok", "/update-user"]) {
      const response = await callAuth(authRequest(path === "/ok" ? "GET" : "POST", path));
      expect(response.status, path).toBe(404);
    }
    const users = await admin.query("select 1 from weft_auth.users where email like 'paolo@%'");
    expect(users.rowCount).toBe(0);

    const right = await signIn();
    expect(right.status).toBe(200);
    expectMatches(sessionCookie(right) ?? "", /^weft\.session_token=.+/, "a session cookie");
  });

  it("gives a session without the second factor only the enrolment page and sign-out", async () => {
    const cookie = sessionCookie(await signIn()) as string;
    const asMarco = { cookie };

    for (const path of ["/", "/contacts", "/agenda", "/settings", "/stato", "/setup", "/sign-in"]) {
      expect(await proxied("GET", path, asMarco), path).toBe(403);
    }
    expect(await proxied("GET", "/two-factor", asMarco)).toBe("allow");
    expect(await proxied("POST", "/sign-out", asMarco)).toBe("allow");
    // No server action, wherever it is sent.
    for (const path of ["/two-factor", "/settings", "/setup"]) {
      expect(await proxied("POST", path, { ...asMarco, "next-action": "7f00" }), path).toBe(403);
    }
    const refused = await proxy(new NextRequest(`${BASE}/contacts`, { headers: asMarco }));
    expectHolds((await refused?.text()) ?? "", '<a href="/two-factor">Go to two-step sign-in</a>');

    // Better Auth's own routes: only sign-out.
    expect((await callAuth(authRequest("GET", "/get-session", cookie))).status).toBe(403);
    const again = await callAuth(
      authRequest("POST", "/sign-in/email", cookie, { email: EMAIL, password: PASSWORD }),
    );
    expect(again.status).toBe(403);
    expect((await callAuth(authRequest("POST", "/sign-up/email", cookie, {}))).status).toBe(404);
    expect((await callAuth(authRequest("GET", "/no-such-route", cookie))).status).toBe(404);
    // OPTIONS is answered by our rules, not by Next.js: 404 on the sign-in
    // routes, known or not; 405 on pages.
    for (const path of ["/sign-in/email", "/no-such-route"]) {
      expect(authOptions(authRequest("OPTIONS", path, cookie)).status, path).toBe(404);
    }
    expect(await proxied("OPTIONS", "/", asMarco)).toBe(405);
    expect(await proxied("OPTIONS", "/contacts")).toBe(405);
    expect(await proxied("OPTIONS", "/sign-out")).toBe(405);

    // Every way of writing the cookie that Better Auth reads as the session is
    // refused the same way.
    expect(await expectRestrictedEverywhere(cookie, BASE)).toBeGreaterThanOrEqual(6);

    // The visitor without a session reaches the public pages, and is sent to
    // sign in from the others (S12).
    for (const path of ["/", "/stato", "/sign-in"]) {
      expect(await proxied("GET", path), path).toBe("allow");
    }
    expect(await proxied("GET", "/contacts")).toBe(303);
    // A forged cookie is no session.
    expect(await proxied("GET", "/stato", { cookie: "weft.session_token=forged.value" })).toBe(
      "allow",
    );
    expect(await proxied("GET", "/contacts", { cookie: "weft.session_token=forged.value" })).toBe(
      303,
    );
  });

  it("binds the app's own calls to Better Auth by the same rules", async () => {
    const auth = createAuth(createPoolOnce(), authSettings());
    const cookie = sessionCookie(await signIn()) as string;
    const status = (run: Promise<unknown>) =>
      run.then(
        () => "allow",
        (error: unknown) => (error as { status?: unknown }).status,
      );
    // Endpoints the app does not use: closed, with or without a session.
    for (const headers of [new Headers(), new Headers({ cookie })]) {
      expect(await status(auth.api.listSessions({ headers }))).toBe("NOT_FOUND");
      expect(await status(auth.api.revokeSessions({ headers }))).toBe("NOT_FOUND");
      expect(
        await status(
          auth.api.signUpEmail({
            body: { name: "Paolo", email: "paolo@bottega-esempio.example", password: PASSWORD },
            headers,
          }),
        ),
      ).toBe("NOT_FOUND");
    }
    // Sign-in, called directly, refused to a request with a restricted session.
    expect(
      await status(
        auth.api.signInEmail({
          body: { email: EMAIL, password: PASSWORD },
          headers: new Headers({ cookie }),
        }),
      ),
    ).toBe("FORBIDDEN");
    // What the app does use still works.
    expect(await auth.api.getSession({ headers: new Headers({ cookie }) })).not.toBeNull();
    expect(await status(auth.api.signInEmail({ body: { email: EMAIL, password: PASSWORD } }))).toBe(
      "allow",
    );
    const users = await admin.query("select 1 from weft_auth.users where email like 'paolo@%'");
    expect(users.rowCount).toBe(0);
  });

  it("reads the session the same way over https, with the __Secure- cookie", async () => {
    const httpsBase = "https://weft.example";
    const base = process.env.WEFT_BASE_URL;
    process.env.WEFT_BASE_URL = httpsBase;
    // An address that is not this computer is reached only through the edge (S12).
    process.env.WEFT_EDGE_SECRET = randomBytes(32).toString("hex");
    try {
      const response = await callAuth(
        new Request(`${httpsBase}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { origin: httpsBase, "content-type": "application/json", ...edgeHeaders() },
          body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
        }),
      );
      expect(response.status).toBe(200);
      const cookie = sessionCookie(response, "__Secure-weft.session_token") as string;
      expectMatches(cookie, /^__Secure-weft\.session_token=.+/, "a secure session cookie");
      expect(await expectRestrictedEverywhere(cookie, httpsBase)).toBeGreaterThanOrEqual(6);
      // The same value under the plain name is what Better Auth says it is, too.
      const plain = cookie.replace(/^__Secure-/, "");
      await expectRestrictedEverywhere(plain, httpsBase);
    } finally {
      process.env.WEFT_BASE_URL = base;
      delete process.env.WEFT_EDGE_SECRET;
    }
  });

  it("signs out from the enrolment page with a plain form of Weft's own origin", async () => {
    const cookie = sessionCookie(await signIn()) as string;
    const post = (headers: Record<string, string>) =>
      signOut(new NextRequest(`${BASE}/sign-out`, { method: "POST", headers }));

    expect((await post({ cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ cookie })).status).toBe(403);
    expect(await proxied("GET", "/contacts", { cookie })).toBe(403);

    const out = await post({ cookie, origin: BASE });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe(`${BASE}/sign-in`);
    expect(out.headers.getSetCookie().some((each) => /^weft\.session_token=;/.test(each))).toBe(
      true,
    );
    // The session is gone from the database: the old cookie is no session any
    // more, so the visitor is sent to sign in.
    expect(await proxied("GET", "/contacts", { cookie })).toBe(303);
  });

  it("refuses with 503, never lets through, when a session cannot be checked", async () => {
    const cookie = sessionCookie(await signIn()) as string;
    const secret = process.env.WEFT_AUTH_SECRET;
    process.env.WEFT_AUTH_SECRET = "too short";
    await closeRuntimePool();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await proxied("GET", "/contacts", { cookie })).toBe(503);
      expect(errors.mock.calls.flat().join(" ")).not.toContain("too short");
    } finally {
      errors.mockRestore();
      process.env.WEFT_AUTH_SECRET = secret;
      await closeRuntimePool();
    }
  });
});

let onePool: pg.Pool | undefined;
/** A runtime pool for checks, closed with the file. */
function createPoolOnce(): pg.Pool {
  onePool ??= createPool(database.urlFor(RUNTIME_ROLE));
  return onePool;
}

afterAll(async () => {
  await onePool?.end();
});
