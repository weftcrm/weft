// SPDX-License-Identifier: AGPL-3.0-only
// The assertions of secret-matchers.ts print a fixed label and a boolean when
// they fail, never the credential the value holds: checked on the real page of
// the recovery codes, on a session as Better Auth reads it, on a redirect and
// on a page that a faulty render filled with a key and a ticket, all holding
// sentinel values. The same checks in the naive form, with the value itself
// handed to the matcher, print the sentinels: the form the tests avoid. How a
// render or a form action ends is checked the same way, with sentinels in an
// unexpected redirect's path and query and in an error's name and message. The
// database tests make the same proof with the real values (two-factor.db.test).
import { describe, expect, it } from "vitest";
import { recoveryCodesPage } from "../lib/second-factor";
import {
  expectEnds,
  expectHolds,
  expectLacks,
  expectLocation,
  expectMatches,
  expectNone,
  leaked,
  printedBy,
  printedByAsync,
} from "./secret-matchers";

const SENTINEL = Object.freeze({
  key: "SNTL KEYA BCDE FGHI JKLM NOPQ RSTU VWXY",
  ticket: "sentinel-ticket_0123456789abcdefghij",
  token: "sentinelTokenAbcdefghijklmnopqrst",
  cookie: "weft.session_token=sentinelCookie0123456789.signature",
});
const CODES = Object.freeze(
  Array.from({ length: 10 }, (_, n) => `SNTL-${String(n).padStart(4, "0")}-ABCD-EFGH`),
);
const ALL = [...Object.values(SENTINEL), ...CODES];

/** A page a faulty render filled with the key and the ticket. */
const FAULTY = `<p data-secret="key">${SENTINEL.key}</p><input type="hidden" name="ticket" value="${SENTINEL.ticket}">`;

/** A session as Better Auth reads it from a cookie: with its token. */
const SESSION = Object.freeze({
  session: { id: "a-session", token: SENTINEL.token, expiresAt: new Date(0) },
  user: { id: "marco", twoFactorEnabled: true },
});

/** A step that ends otherwise than expected: a redirect with sentinels in its path and query. */
const strayRedirect = () =>
  Promise.reject(
    Object.assign(new Error("NEXT_REDIRECT"), {
      digest: `NEXT_REDIRECT;replace;/two-factor/${SENTINEL.ticket}?ticket=${SENTINEL.ticket};307;`,
    }),
  );
/** A step that fails with sentinels in its error's name and message. */
const strayError = () =>
  Promise.reject(
    Object.assign(new Error(`failed with ${SENTINEL.token}`), {
      name: `Sentinel${SENTINEL.token}Error`,
    }),
  );

describe("secret matchers", () => {
  it("print no credential when they fail, on the real page of the recovery codes and the other values", () => {
    const codesPage = recoveryCodesPage(new Headers({ "accept-language": "en" }), CODES);
    expect(leaked(codesPage, CODES), "the page shows every sentinel code").toBe(CODES.length);
    const redirect = new Response(null, {
      status: 303,
      headers: { location: `https://weft.example/two-factor?ticket=${SENTINEL.ticket}` },
    });
    const outputs = [
      printedBy(() => expectHolds(codesPage, "a text the page does not hold")),
      printedBy(() => expectLacks(codesPage, 'data-secret="recovery-codes"')),
      printedBy(() => expectMatches(codesPage, /^never$/, "the page is something else")),
      printedBy(() => expectLacks(FAULTY, 'data-secret="key"')),
      printedBy(() => expectLacks(FAULTY, 'name="ticket"')),
      printedBy(() => expectNone(SESSION, "the session is closed")),
      printedBy(() => expectNone(SENTINEL.cookie, "no session cookie")),
      printedBy(() => expectLocation(redirect, "https://weft.example/two-factor?error=code")),
    ];
    for (const output of outputs) {
      expect(leaked(output, ALL), "sentinels a failing assertion printed").toBe(0);
    }
    expect(outputs[0]?.includes("holds: a text the page does not hold"), "the label").toBe(true);
  });

  it("print no credential when a step ends otherwise: an unexpected path or query, or an error's name or message", async () => {
    const outputs = [
      await printedByAsync(() => expectEnds(strayRedirect(), { redirect: "/two-factor" })),
      await printedByAsync(() => expectEnds(strayRedirect(), { notFound: true })),
      await printedByAsync(() => expectEnds(strayError(), { redirect: "/sign-in" }, "a label")),
      await printedByAsync(() => expectEnds(strayError(), { notFound: true })),
    ];
    for (const output of outputs) {
      expect(leaked(output, ALL), "sentinels a failing assertion printed").toBe(0);
    }
    expect(outputs[0]?.includes("ends with a redirect to /two-factor"), "the label").toBe(true);
    // The naive forms, with what happened handed to the matcher, print them.
    const caught = async (step: () => Promise<unknown>) =>
      (await step().catch((error: unknown) => error)) as Error & { digest?: string };
    const redirect = await caught(strayRedirect);
    const error = await caught(strayError);
    const naive = [
      printedBy(() => expect(redirect.digest).toMatch(/^NEXT_REDIRECT;replace;\/two-factor;/)),
      printedBy(() => expect(`other: ${error.name}`).toBe("NEXT_HTTP_ERROR_FALLBACK;404")),
    ];
    expect(
      naive.map((output) => leaked(output, ALL) > 0),
      "the naive forms print sentinels",
    ).toEqual([true, true]);
  });

  it("would print the credentials if the value itself went to the matcher", () => {
    const codesPage = recoveryCodesPage(new Headers({ "accept-language": "en" }), CODES);
    const naive = [
      printedBy(() => expect(codesPage).toContain("a text the page does not hold")),
      printedBy(() => expect(FAULTY).not.toContain('data-secret="key"')),
      printedBy(() => expect(SESSION).toBeNull()),
      printedBy(() => expect(SENTINEL.cookie).toBeUndefined()),
    ];
    expect(
      naive.map((output) => leaked(output, ALL) > 0),
      "the naive forms print sentinels",
    ).toEqual([true, true, true, true]);
  });
});
