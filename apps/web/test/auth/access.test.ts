// SPDX-License-Identifier: AGPL-3.0-only
// Who may reach what (lib/access.ts), and the checks around it, without a database.
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DELETE as authDelete,
  GET as authGet,
  OPTIONS as authOptions,
  PATCH as authPatch,
  POST as authPost,
  PUT as authPut,
} from "../../app/api/auth/[...all]/route";
import {
  appAccess,
  authRouteAccess,
  ENROLMENT_PATH,
  internalAuthAccess,
  PUBLIC_PATHS,
  SECOND_FACTOR_ENDPOINTS,
  SECOND_FACTOR_FORMS,
  SIGN_OUT_PATH,
  sameOrigin,
  visitorOf,
} from "../../lib/access";
import { AuthConfigError, authSettings, TELEMETRY_VARIABLES } from "../../lib/auth";
import { EDGE_HEADER, EdgeConfigError, edgeRefusal, edgeSecret, throughEdge } from "../../lib/edge";
import { refusalPage } from "../../lib/refusal";
import { proxy } from "../../proxy";

const SECRET = "x".repeat(32);

describe("sign-in routes", () => {
  it("are closed unless listed: sign-up, password reset, account changes and unknown routes answer 404", () => {
    for (const visitor of ["anonymous", "restricted", "full"] as const) {
      for (const [method, path] of <[string, string][]>[
        ["POST", "/sign-up/email"],
        ["POST", "/request-password-reset"],
        ["POST", "/reset-password"],
        ["POST", "/change-password"],
        ["POST", "/update-user"],
        ["POST", "/delete-user"],
        ["GET", "/list-sessions"],
        ["GET", "/ok"],
        ["GET", "/error"],
        ["GET", "/sign-in/email"],
        ["POST", "/sign-in/social"],
        ["POST", "/get-session"],
        ["GET", "/sign-out"],
        ["POST", "/Sign-In/Email"],
        ["POST", "/sign-in/email/"],
        ["POST", ""],
        ["GET", "/constructor"],
        ["GET", "/__proto__"],
        ["OPTIONS", "/sign-in/email"],
        ["OPTIONS", "/get-session"],
        ["OPTIONS", "/sign-out"],
        ["OPTIONS", "/no-such-route"],
      ]) {
        expect(authRouteAccess(method, path, visitor), `${visitor} ${method} ${path}`).toBe(404);
      }
    }
  });

  it("let anyone sign in, read the session and sign out", () => {
    for (const visitor of ["anonymous", "full"] as const) {
      expect(authRouteAccess("POST", "/sign-in/email", visitor)).toBe("allow");
      expect(authRouteAccess("GET", "/get-session", visitor)).toBe("allow");
      expect(authRouteAccess("POST", "/sign-out", visitor)).toBe("allow");
    }
  });

  it("let a session without the second factor only sign out", () => {
    expect(authRouteAccess("POST", "/sign-out", "restricted")).toBe("allow");
    expect(authRouteAccess("POST", "/sign-in/email", "restricted")).toBe(403);
    expect(authRouteAccess("GET", "/get-session", "restricted")).toBe(403);
    expect(authRouteAccess("HEAD", "/get-session", "restricted")).toBe(403);
  });
});

describe("the app's own calls to Better Auth", () => {
  it("reach only reading the session, sign-in and sign-out; every other endpoint is 404", () => {
    for (const visitor of ["anonymous", "restricted", "full"] as const) {
      expect(internalAuthAccess("/get-session", visitor)).toBe("allow");
      expect(internalAuthAccess("/sign-out", visitor)).toBe("allow");
      for (const path of [
        "/list-sessions",
        "/revoke-sessions",
        "/sign-up/email",
        "/change-password",
        "/update-user",
        "/delete-user",
        "/request-password-reset",
        "/ok",
        "",
        "/__proto__",
        "/two-factor/enable",
        "/two-factor/verify-totp",
        "/two-factor/verify-backup-code",
        "/weft/two-factor",
        "/weft/two-factor/enrol/",
      ]) {
        expect(internalAuthAccess(path, visitor), `${visitor} ${path}`).toBe(404);
      }
    }
  });

  it("reach the second-factor steps only for a session that has not passed the second factor", () => {
    for (const path of Object.values(SECOND_FACTOR_ENDPOINTS)) {
      expect(internalAuthAccess(path, "restricted"), path).toBe("allow");
      expect(internalAuthAccess(path, "anonymous"), path).toBe(403);
    }
    for (const path of [SECOND_FACTOR_ENDPOINTS.verify, SECOND_FACTOR_ENDPOINTS.recover]) {
      expect(internalAuthAccess(path, "full"), path).toBe(403);
    }
    // A full session that needs no second factor (S11) may enrol one by
    // choice; the step refuses a session that passed one, or a person who has one.
    expect(internalAuthAccess(SECOND_FACTOR_ENDPOINTS.enrol, "full")).toBe("allow");
  });

  it("never expose the second-factor steps as sign-in routes over HTTP", () => {
    for (const visitor of ["anonymous", "restricted", "full"] as const) {
      for (const path of Object.values(SECOND_FACTOR_ENDPOINTS)) {
        expect(authRouteAccess("POST", path, visitor), `${visitor} ${path}`).toBe(404);
      }
    }
  });

  it("refuse sign-in to a request that holds a session without the second factor", () => {
    expect(internalAuthAccess("/sign-in/email", "anonymous")).toBe("allow");
    expect(internalAuthAccess("/sign-in/email", "full")).toBe("allow");
    expect(internalAuthAccess("/sign-in/email", "restricted")).toBe(403);
  });
});

describe("pages and server actions", () => {
  it("answer GET, HEAD and POST only: OPTIONS and the rest are 405, for every visitor", () => {
    for (const visitor of ["anonymous", "restricted", "full"] as const) {
      for (const method of ["OPTIONS", "PUT", "PATCH", "DELETE", "TRACE", "CONNECT", "PROPFIND"]) {
        for (const path of ["/", ENROLMENT_PATH, SIGN_OUT_PATH, "/setup"]) {
          expect(appAccess(method, path, false, visitor), `${visitor} ${method} ${path}`).toBe(405);
        }
      }
      expect(appAccess("options", "/", true, visitor)).toBe(405);
    }
  });

  it("stay open to sessions with the second factor", () => {
    for (const path of ["/", "/contacts", "/agenda", "/settings", "/stato", "/anything"]) {
      expect(appAccess("GET", path, false, "full"), path).toBe("allow");
      expect(appAccess("POST", path, true, "full"), path).toBe("allow");
    }
  });

  it("are closed to anonymous visitors but for the public pages: any other page sends them to sign in, any other post or server action is 403", () => {
    const anonymous = (method: string, path: string, action = false) =>
      appAccess(method, path, action, "anonymous");
    expect(PUBLIC_PATHS).toEqual([
      "/",
      "/sign-in",
      "/forgot-password",
      "/reset-password",
      "/setup",
      "/stato",
      "/files/s",
      "/files/s/preview",
      "/files/s/download",
    ]);
    for (const path of PUBLIC_PATHS) {
      expect(anonymous("GET", path), path).toBe("allow");
      expect(anonymous("HEAD", path), path).toBe("allow");
      // Their forms are server actions.
      expect(anonymous("POST", path, true), path).toBe("allow");
    }
    // Sign-out ends nothing for them, and lands on the sign-in page.
    expect(anonymous("POST", SIGN_OUT_PATH)).toBe("allow");
    expect(anonymous("POST", SIGN_OUT_PATH, true)).toBe(403);
    expect(anonymous("GET", SIGN_OUT_PATH)).toBe("sign-in");
    for (const path of [
      "/contacts",
      "/agenda",
      "/settings",
      ENROLMENT_PATH,
      ...Object.values(SECOND_FACTOR_FORMS),
      "/anything",
      "/api/auth",
      // Exact paths: a variant of a public one is closed too.
      "/sign-in/",
      "/Sign-In",
      "/stato/x",
      "//",
      "/%73ign-in",
    ]) {
      expect(anonymous("GET", path), path).toBe("sign-in");
      expect(anonymous("HEAD", path), path).toBe("sign-in");
      expect(anonymous("POST", path), path).toBe(403);
      expect(anonymous("POST", path, true), path).toBe(403);
      expect(anonymous("GET", path, true), path).toBe(403);
    }
  });

  it("give a session without the second factor the enrolment page and sign-out, and 403 for the rest", () => {
    const restricted = (method: string, path: string, action = false) =>
      appAccess(method, path, action, "restricted");
    expect(restricted("GET", ENROLMENT_PATH)).toBe("allow");
    expect(restricted("HEAD", ENROLMENT_PATH)).toBe("allow");
    expect(restricted("POST", SIGN_OUT_PATH)).toBe("allow");
    for (const form of Object.values(SECOND_FACTOR_FORMS)) {
      expect(restricted("POST", form), form).toBe("allow");
      expect(restricted("GET", form), form).toBe(403);
      expect(restricted("POST", form, true), form).toBe(403);
      expect(restricted("POST", `${form}/`), form).toBe(403);
    }
    expect(SECOND_FACTOR_FORMS).toEqual({
      enrol: "/two-factor/enrol",
      verify: "/two-factor/verify",
      recover: "/two-factor/recover",
    });
    for (const path of [
      "/",
      "/contacts",
      "/agenda",
      "/settings",
      "/stato",
      "/setup",
      "/sign-in",
      "/two-factor/",
      "/anything",
    ]) {
      expect(restricted("GET", path), path).toBe(403);
    }
    expect(restricted("GET", SIGN_OUT_PATH)).toBe(403);
    expect(restricted("POST", ENROLMENT_PATH)).toBe(403);
    // No server action at all, wherever it is sent, the enrolment page included.
    for (const path of [ENROLMENT_PATH, SIGN_OUT_PATH, "/settings", "/setup", "/sign-in"]) {
      expect(restricted("POST", path, true), path).toBe(403);
    }
  });

  it("tell the three kinds of visitor apart by the session", () => {
    expect(visitorOf(null)).toBe("anonymous");
    expect(visitorOf(undefined)).toBe("anonymous");
    // What the session is now is the database's answer (S11), read with it.
    expect(visitorOf({ standing: "restricted" })).toBe("restricted");
    expect(visitorOf({ standing: "full" })).toBe("full");
    expect(visitorOf({ standing: "other" as "full" })).toBe("restricted");
  });
});

describe("sign-in checks", () => {
  it("accept a sign-out form only from Weft's own origin", () => {
    const origin = "https://weft.example";
    expect(sameOrigin(new Headers({ origin }), origin)).toBe(true);
    expect(sameOrigin(new Headers({ origin: "https://evil.example" }), origin)).toBe(false);
    expect(sameOrigin(new Headers({ origin: "null" }), origin)).toBe(false);
    // A no-referrer page posts Origin: null. Same-origin Fetch Metadata still
    // admits it; a foreign origin does not, even beside that metadata.
    expect(
      sameOrigin(new Headers({ origin: "null", "sec-fetch-site": "same-origin" }), origin),
    ).toBe(true);
    expect(
      sameOrigin(new Headers({ origin: "null", "sec-fetch-site": "cross-site" }), origin),
    ).toBe(false);
    expect(
      sameOrigin(
        new Headers({ origin: "https://evil.example", "sec-fetch-site": "same-origin" }),
        origin,
      ),
    ).toBe(false);
    expect(sameOrigin(new Headers({ "sec-fetch-site": "same-origin" }), origin)).toBe(true);
    expect(sameOrigin(new Headers({ "sec-fetch-site": "cross-site" }), origin)).toBe(false);
    expect(sameOrigin(new Headers(), origin)).toBe(false);
  });

  it("need a long secret and an https address, except on this computer, and never print them", () => {
    const settings = (env: Record<string, string>) => authSettings(env as NodeJS.ProcessEnv);
    // The secret reaches the matcher only as whether it is the one set.
    const read = settings({ WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "https://weft.example/x" });
    expect(read.secret === SECRET, "the secret set").toBe(true);
    expect(read.baseURL).toBe("https://weft.example");
    expect(Object.keys(read).sort()).toEqual(["baseURL", "secret"]);
    expect(
      settings({ WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "http://127.0.0.1:3100" }).baseURL,
    ).toBe("http://127.0.0.1:3100");
    const short = "s".repeat(31);
    for (const env of [
      {},
      { WEFT_BASE_URL: "https://weft.example" },
      { WEFT_AUTH_SECRET: short, WEFT_BASE_URL: "https://weft.example" },
      { WEFT_AUTH_SECRET: SECRET },
      { WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "weft.example" },
      { WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "http://weft.example" },
      { WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "https://marco:pw@weft.example" },
      { WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "https://marco@weft.example" },
      { WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "mailto:marco@weft.example" },
    ]) {
      const error = (() => {
        try {
          settings(env);
        } catch (caught) {
          return caught;
        }
      })();
      const label = JSON.stringify(Object.keys(env));
      expect(error instanceof AuthConfigError, `${label}: refused`).toBe(true);
      expect(String(error).includes(short), `${label}: the error holds the short secret`).toBe(
        false,
      );
      expect(String(error).includes(SECRET), `${label}: the error holds the secret`).toBe(false);
    }
  });
});

describe("the sign-in redirect", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("goes to the origin of Weft's own address, checked as sign-in checks it, and to the request's own origin without a valid one", async () => {
    const EDGE = "e".repeat(32);
    vi.stubEnv("WEFT_EDGE_SECRET", EDGE);
    vi.stubEnv("WEFT_DATABASE_URL", "");
    const signInFrom = async (base: string | undefined) => {
      vi.stubEnv("WEFT_BASE_URL", base);
      const answer = await proxy(
        new NextRequest("http://127.0.0.1:3100/contacts", { headers: { [EDGE_HEADER]: EDGE } }),
      );
      expect(answer?.status, String(base)).toBe(303);
      return answer?.headers.get("location");
    };
    expect(await signInFrom("https://weft.example/some/path?x=1#y")).toBe(
      "https://weft.example/sign-in",
    );
    expect(await signInFrom("https://weft.example:8443")).toBe("https://weft.example:8443/sign-in");
    expect(await signInFrom("http://localhost:3000/")).toBe("http://localhost:3000/sign-in");
    // Not a valid address for sign-in (which is then not configured): the
    // address of the request, never what the setting holds.
    for (const base of [
      undefined,
      "",
      "weft.example",
      "http://weft.example",
      "https://marco:pw@weft.example",
      "https://marco@weft.example",
      "mailto:marco@weft.example",
      "javascript:alert(1)",
    ]) {
      // (Next.js writes 127.0.0.1 in the request's address as localhost.)
      expect(await signInFrom(base), String(base)).toBe("http://localhost:3100/sign-in");
    }
  });
});

describe("session cookie", () => {
  it("is read with the parser Better Auth's getSession uses: the same copy of better-call", () => {
    const fromHere = createRequire(import.meta.url);
    const fromBetterAuth = createRequire(fromHere.resolve("better-auth"));
    // The very same copy of the module, so the same parser.
    expect(realpathSync(fromHere.resolve("better-call"))).toBe(
      realpathSync(fromBetterAuth.resolve("better-call")),
    );
  });
});

describe("telemetry", () => {
  it("is refused at start when the environment would turn it on", () => {
    const settingsOf = (env: Record<string, string>) => authSettings(env as NodeJS.ProcessEnv);
    const base = { WEFT_AUTH_SECRET: SECRET, WEFT_BASE_URL: "https://weft.example" };
    for (const name of TELEMETRY_VARIABLES) {
      for (const value of ["1", "true", "TRUE", "yes", "on"]) {
        expect(() => settingsOf({ ...base, [name]: value }), `${name}=${value}`).toThrow(
          AuthConfigError,
        );
      }
      for (const value of ["", "0", "false", "False"]) {
        expect(settingsOf({ ...base, [name]: value }).baseURL, `${name}=${value}`).toBe(
          "https://weft.example",
        );
      }
    }
    expect(TELEMETRY_VARIABLES).toEqual(["BETTER_AUTH_TELEMETRY", "BETTER_AUTH_TELEMETRY_DEBUG"]);
  });
});

describe("refusal page", () => {
  it("says in the visitor's language why, links to the enrolment page, and is never cached", async () => {
    const english = refusalPage(new Headers(), 403);
    expect(english.status).toBe(403);
    expect(english.headers.get("cache-control")).toBe("no-store");
    const html = await english.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain("<h1>Not allowed</h1>");
    expect(html).toContain('<a href="/two-factor">Go to two-step sign-in</a>');
    expect(html).not.toContain("<script");

    const italian = await refusalPage(new Headers({ cookie: "weft_locale=it" }), 403).text();
    expect(italian).toContain("<h1>Non permesso</h1>");
    expect(italian).toContain("Vai all'accesso in due passaggi");

    const unavailable = refusalPage(new Headers({ "accept-language": "it-IT" }), 503);
    expect(unavailable.status).toBe(503);
    const text = await unavailable.text();
    expect(text).toContain("<h1>Non disponibile</h1>");
    expect(text).not.toContain("/two-factor");
  });

  it("tells a visitor who is not signed in to sign in, in their language", async () => {
    const english = refusalPage(new Headers(), 403, "anonymous");
    expect(english.status).toBe(403);
    expect(english.headers.get("cache-control")).toBe("no-store");
    const html = await english.text();
    expect(html).toContain("Sign in before you use this part of Weft.");
    expect(html).toContain('<a href="/sign-in">Go to sign-in</a>');
    expect(html).not.toContain("/two-factor");
    const italian = await refusalPage(
      new Headers({ cookie: "weft_locale=it" }),
      403,
      "anonymous",
    ).text();
    expect(italian).toContain("Accedi prima di usare questa parte di Weft.");
    expect(italian).toContain('<a href="/sign-in">Vai all\'accesso</a>');
  });
});

describe("the trusted edge", () => {
  const EDGE = "e".repeat(32);

  it("is required for an address that is not this computer, needs a long secret, and is never printed", () => {
    const secretOf = (env: Record<string, string>) => edgeSecret(env as NodeJS.ProcessEnv);
    // No edge on this computer, or while sign-in has no address.
    for (const env of [
      {},
      { WEFT_BASE_URL: "" },
      { WEFT_BASE_URL: "http://127.0.0.1:3100" },
      { WEFT_BASE_URL: "http://localhost:3000" },
      { WEFT_BASE_URL: "http://127.0.0.1:3100", WEFT_EDGE_SECRET: "" },
    ]) {
      expect(secretOf(env), JSON.stringify(env)).toBeUndefined();
    }
    // The secret reaches the matcher only as whether it is the one set.
    for (const base of ["https://weft.example", "http://127.0.0.1:3100", ""]) {
      expect(secretOf({ WEFT_BASE_URL: base, WEFT_EDGE_SECRET: EDGE }) === EDGE, base).toBe(true);
    }
    const short = "s".repeat(31);
    for (const env of [
      { WEFT_BASE_URL: "https://weft.example" },
      { WEFT_BASE_URL: "https://127.0.0.1.example" },
      { WEFT_BASE_URL: "http://192.168.1.20:3000" },
      { WEFT_BASE_URL: "weft.example" },
      { WEFT_BASE_URL: "https://weft.example", WEFT_EDGE_SECRET: short },
      { WEFT_BASE_URL: "http://127.0.0.1:3100", WEFT_EDGE_SECRET: short },
    ]) {
      const error = (() => {
        try {
          secretOf(env);
        } catch (caught) {
          return caught;
        }
      })();
      const label = JSON.stringify(env.WEFT_BASE_URL);
      expect(error instanceof EdgeConfigError, `${label}: refused`).toBe(true);
      expect(String(error).includes(short), `${label}: the error holds the short secret`).toBe(
        false,
      );
    }
  });

  it("lets through only a request that carries its secret, and every request when there is none", async () => {
    const headers = (entries: Record<string, string>) => new Headers(entries);
    expect(throughEdge(headers({ [EDGE_HEADER]: EDGE }), EDGE)).toBe(true);
    for (const entries of [
      {},
      { [EDGE_HEADER]: "" },
      { [EDGE_HEADER]: EDGE.slice(1) },
      { [EDGE_HEADER]: `${EDGE}e` },
      { [EDGE_HEADER]: EDGE.toUpperCase() },
      // The client address alone proves nothing.
      { "x-weft-client-ip": "203.0.113.7" },
      { "x-forwarded-for": "203.0.113.7" },
    ]) {
      expect(throughEdge(headers(entries), EDGE), JSON.stringify(Object.keys(entries))).toBe(false);
    }
    expect(throughEdge(headers({}), undefined)).toBe(true);
    expect(EDGE_HEADER).toBe("x-weft-edge-secret");
    const refused = edgeRefusal();
    expect(refused.status).toBe(403);
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(await refused.text()).toBe("");
  });

  describe("on the sign-in routes", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });
    const HANDLERS = {
      GET: authGet,
      POST: authPost,
      PUT: authPut,
      PATCH: authPatch,
      DELETE: authDelete,
      OPTIONS: authOptions,
    };
    const METHODS = Object.keys(HANDLERS) as (keyof typeof HANDLERS)[];
    const call = async (method: keyof typeof HANDLERS, entries: Record<string, string>) =>
      HANDLERS[method](
        new Request("http://127.0.0.1:3100/api/auth/sign-in/email", {
          method,
          headers: { "x-weft-client-ip": "203.0.113.7", ...entries },
        }),
      );

    it("is checked by every method before Better Auth does any work, so a request that bypassed it never reaches the rate limit of the address it names", async () => {
      // Sign-in has its address and secret, but no database: Better Auth
      // cannot run (503), so only a check before it can answer 403.
      vi.stubEnv("WEFT_BASE_URL", "http://127.0.0.1:3100");
      vi.stubEnv("WEFT_AUTH_SECRET", SECRET);
      vi.stubEnv("WEFT_EDGE_SECRET", EDGE);
      vi.stubEnv("WEFT_DATABASE_URL", "");
      vi.spyOn(console, "error").mockImplementation(() => {});
      for (const method of METHODS) {
        for (const entries of [{}, { [EDGE_HEADER]: "" }, { [EDGE_HEADER]: "w".repeat(32) }]) {
          const label = `${method} ${JSON.stringify(Object.keys(entries))}`;
          const answer = await call(method, entries);
          expect(answer.status, label).toBe(403);
          expect(await answer.text(), label).toBe("");
        }
        // Through the edge, the request reaches Better Auth (here unavailable),
        // and OPTIONS its refusal.
        const passed = await call(method, { [EDGE_HEADER]: EDGE });
        expect(passed.status, method).toBe(method === "OPTIONS" ? 404 : 503);
      }
    });

    it("answers 503 to every method while it is not configured, whatever the request carries", async () => {
      vi.stubEnv("WEFT_BASE_URL", "https://weft.example");
      vi.stubEnv("WEFT_AUTH_SECRET", SECRET);
      vi.stubEnv("WEFT_EDGE_SECRET", "");
      vi.stubEnv("WEFT_DATABASE_URL", "");
      vi.spyOn(console, "error").mockImplementation(() => {});
      for (const method of METHODS) {
        for (const entries of [{}, { [EDGE_HEADER]: EDGE }]) {
          const answer = await call(method, entries);
          const label = `${method} ${JSON.stringify(Object.keys(entries))}`;
          expect(answer.status, label).toBe(503);
          expect(answer.headers.get("cache-control"), label).toBe("no-store");
          expect(await answer.json(), label).toEqual({ code: "UNAVAILABLE" });
        }
      }
    });
  });
});
