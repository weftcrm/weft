// SPDX-License-Identifier: AGPL-3.0-only
// The sign-in log (lib/log.ts): event names and approved codes only, never the
// text or the details of an error, from our code or from Better Auth.
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { betterAuthLog, errorCodes, LOG_EVENTS, type LogEvent, logEvent } from "../../lib/log";

const SENTINEL = "sentinel-7Q3Z-marco@bottega-esempio.example";

/** An error the way a driver or Better Auth may build one: request data everywhere. */
function leaky(): Error {
  const error = new Error(`duplicate key: ${SENTINEL}`) as Error & Record<string, unknown>;
  error.name = "DatabaseError";
  error.code = "23505";
  error.detail = `Key (email)=(${SENTINEL}) already exists.`;
  error.body = { message: SENTINEL, email: SENTINEL };
  error.cause = new Error(SENTINEL);
  error.stack = `DatabaseError: ${SENTINEL}\n    at somewhere`;
  return error;
}

let printed: MockInstance<typeof console.error>;
const output = () => printed.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

beforeEach(() => {
  printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  printed.mockRestore();
});

describe("sign-in log", () => {
  it("keeps only the class name, the code and the status of an error", () => {
    expect(errorCodes(leaky())).toBe("name=DatabaseError code=23505");
    expect(errorCodes({ name: "APIError", statusCode: 400, status: "BAD_REQUEST" })).toBe(
      "name=APIError status=400",
    );
    expect(
      errorCodes({ name: "APIError", code: "INVALID_EMAIL_OR_PASSWORD", statusCode: 401 }),
    ).toBe("name=APIError code=INVALID_EMAIL_OR_PASSWORD status=401");
    expect(errorCodes({ code: "ECONNREFUSED" })).toBe("code=ECONNREFUSED");
    expect(errorCodes({ name: SENTINEL, code: SENTINEL, status: SENTINEL })).toBe(
      "name=other code=other",
    );
    expect(errorCodes({ name: "Error", code: "lower-case code", statusCode: 99_999 })).toBe(
      "name=Error code=other",
    );
    for (const value of [undefined, null, SENTINEL, 42]) expect(errorCodes(value)).toBe("");
  });

  it("prints a name or a code it does not list as other, even one shaped like a real one", () => {
    // Shaped exactly like what the old format rules let through: a class name,
    // an upper-case code, an SQLSTATE.
    const ALNUM = "Sentinel7Q3ZMarco";
    for (const [name, code] of [
      [ALNUM, ALNUM.toUpperCase()],
      [`${ALNUM}Error`, "MARCO_BOTTEGA_ESEMPIO"],
      ["Marco", "7Q3ZK"],
    ]) {
      expect(errorCodes({ name, code, statusCode: 500 }), `${name} ${code}`).toBe(
        "name=other code=other status=500",
      );
    }
    logEvent("sign-in.unavailable", { name: ALNUM, code: ALNUM.toUpperCase() });
    betterAuthLog("error", ALNUM, { name: ALNUM, code: "MARCO_BOTTEGA_ESEMPIO" });
    expect(output()).toBe(
      [
        "weft: sign-in.unavailable name=other code=other",
        "weft: better-auth.error name=other code=other",
      ].join("\n"),
    );
    expect(output().toLowerCase()).not.toContain("sentinel");
    expect(output().toLowerCase()).not.toContain("marco");
  });

  it("logs only events from its fixed list", () => {
    expect(LOG_EVENTS).toEqual([...new Set(LOG_EVENTS)].sort());
    logEvent(SENTINEL as LogEvent);
    expect(output()).toBe("weft: other");
  });

  it("prints our event with the approved codes, never the message, the details or the stack", () => {
    logEvent("setup.sign-in-failed", leaky());
    logEvent("sign-in.unavailable", SENTINEL);
    logEvent("proxy.session-unchecked");
    expect(output()).toBe(
      [
        "weft: setup.sign-in-failed name=DatabaseError code=23505",
        "weft: sign-in.unavailable",
        "weft: proxy.session-unchecked",
      ].join("\n"),
    );
    expect(output()).not.toContain("sentinel");
  });

  it("keeps only the level of Better Auth's own lines and the codes of their errors, never the text", () => {
    betterAuthLog("error", `Failed to sign in ${SENTINEL}`, leaky(), { email: SENTINEL });
    betterAuthLog("warn", "User not found");
    betterAuthLog(SENTINEL, SENTINEL, SENTINEL);
    expect(output()).toBe(
      [
        "weft: better-auth.error name=DatabaseError code=23505",
        "weft: better-auth.warn",
        "weft: better-auth.other",
      ].join("\n"),
    );
  });
});

describe("sign-in errors", () => {
  /** A pool whose every connection fails with an error full of request data. */
  const failingPool = () =>
    ({
      connect: async () => {
        throw leaky();
      },
      query: async () => {
        throw leaky();
      },
      end: async () => undefined,
      on: () => undefined,
    }) as unknown as import("pg").Pool;

  const everyConsole = () =>
    (["error", "warn", "info", "log", "debug"] as const).map((method) =>
      method === "error" ? printed : vi.spyOn(console, method).mockImplementation(() => undefined),
    );

  it("reach the server log from Better Auth without their text or details", async () => {
    const spies = everyConsole();
    const { createAuth } = await import("../../lib/auth");
    const auth = createAuth(failingPool(), {
      secret: "x".repeat(32),
      baseURL: "http://127.0.0.1:3100",
    });
    // Better Auth's own logger is ours: whatever it is handed, only codes come out.
    const context = await auth.$context;
    context.logger.error(`Failed to sign in ${SENTINEL}`, leaky(), { email: SENTINEL });
    context.logger.warn(SENTINEL);
    // A failing database reaches the caller as the error (the route filters it, below).
    const failed = await auth
      .handler(
        new Request("http://127.0.0.1:3100/api/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://127.0.0.1:3100" },
          body: JSON.stringify({ email: "marco@bottega-esempio.example", password: SENTINEL }),
        }),
      )
      .then(
        async (response) => `${response.status} ${await response.text()}`,
        (error: unknown) => errorCodes(error),
      );
    expect(failed).not.toContain("sentinel");
    const all = spies.flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" ")));
    expect(all.length).toBeGreaterThanOrEqual(2);
    for (const line of all) {
      expect(line).toMatch(/^weft: /);
      expect(line).not.toContain("sentinel");
    }
    for (const spy of spies) if (spy !== printed) spy.mockRestore();
  });

  it("reach the server log from the sign-in route as an event and codes only", async () => {
    vi.resetModules();
    vi.doMock("../../lib/auth", async (original) => ({
      ...(await original<typeof import("../../lib/auth")>()),
      handleAuthRequest: async () => {
        throw leaky();
      },
    }));
    const route = await import("../../app/api/auth/[...all]/route");
    const response = await route.POST(
      new Request("http://127.0.0.1:3100/api/auth/sign-in/email", { method: "POST" }),
    );
    expect(response.status).toBe(503);
    expect(output()).toBe("weft: sign-in-routes.unavailable name=DatabaseError code=23505");
    vi.doUnmock("../../lib/auth");
  });
});
