// SPDX-License-Identifier: AGPL-3.0-only
// Assertions for values that can hold a credential: a page with the key of the
// authenticator app, the ticket of an enrolment or the recovery codes (S07), a
// session with its token, a cookie, an install code (S05), a redirect, an error
// name or a message a faulty step could fill with one. The matcher gets only a boolean and a fixed label,
// so a failing test prints the label and "true"/"false", and the CI log keeps no
// credential, also when the render is faulty and holds one it should not.
// secret-matchers.test.ts fails each of them on purpose, on a real render with
// sentinel values, and checks what the error would print.
import { expect } from "vitest";

/** Asserts that `text` holds `fragment`, a fixed text: the label is the fragment, never `text`. */
export function expectHolds(text: string, fragment: string): void {
  expect(text.includes(fragment), `holds: ${fragment}`).toBe(true);
}

/** Asserts that `text` does not hold `fragment`, a fixed text. */
export function expectLacks(text: string, fragment: string): void {
  expect(text.includes(fragment), `lacks: ${fragment}`).toBe(false);
}

/** Asserts that `text` matches `pattern`: the label is `label`, never `text`. */
export function expectMatches(text: string, pattern: RegExp, label: string): void {
  expect(pattern.test(text), label).toBe(true);
}

/** Asserts that `value` (a session, a cookie, an offer) is absent: the matcher sees only whether it is. */
export function expectNone(value: unknown, label: string): void {
  expect(value === null || value === undefined, label).toBe(true);
}

/** Asserts that `response` redirects to `expected`, a fixed address. */
export function expectLocation(response: Response, expected: string): void {
  expect(response.headers.get("location") === expected, `redirects to ${expected}`).toBe(true);
}

/**
 * How a render or a form action is expected to end, as Next.js tells it in the
 * digest of the error that ends it: a redirect (with `replace`) to a fixed
 * address, path and query, optionally with its status, or the 404 page.
 */
export type Ending = { redirect: string; status?: number } | { notFound: true };

/** The label of `ending`: built from the expected ending only, never from what happened. */
const endingLabel = (ending: Ending) =>
  "redirect" in ending
    ? `ends with a redirect to ${ending.redirect}${ending.status ? ` (${ending.status})` : ""}`
    : "ends with the 404 page";

/**
 * Asserts that `run` (a render or a form action) ends as `ending` says. How it
 * really ended is compared here and never handed to the matcher: a faulty step
 * that put a code, a ticket or a token into its redirect, its error's name or
 * its message prints only the label and "false".
 */
export async function expectEnds(
  run: Promise<unknown>,
  ending: Ending,
  label?: string,
): Promise<void> {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  const digest = (error as { digest?: unknown } | undefined)?.digest;
  let ended = false;
  if (typeof digest === "string") {
    if ("redirect" in ending) {
      const redirect = /^NEXT_REDIRECT;replace;([^;]*);(\d+);/.exec(digest);
      ended =
        redirect !== null &&
        redirect[1] === ending.redirect &&
        (ending.status === undefined || Number(redirect[2]) === ending.status);
    } else {
      ended = digest === "NEXT_HTTP_ERROR_FALLBACK;404";
    }
  }
  expect(
    ended,
    label === undefined ? endingLabel(ending) : `${endingLabel(ending)}: ${label}`,
  ).toBe(true);
}

/** Everything a failed assertion carries that a reporter may print, or throws when it passes. */
export function printedBy(run: () => void): string {
  try {
    run();
  } catch (error) {
    const fields = error as Record<string, unknown>;
    return [
      String(error),
      (error as Error).stack ?? "",
      JSON.stringify(fields.actual ?? null),
      JSON.stringify(fields.expected ?? null),
      String(fields.diff ?? ""),
    ].join("\n");
  }
  throw new Error("the assertion was expected to fail");
}

/** As printedBy, for an assertion that awaits. */
export async function printedByAsync(run: () => Promise<void>): Promise<string> {
  try {
    await run();
  } catch (error) {
    return printedBy(() => {
      throw error;
    });
  }
  throw new Error("the assertion was expected to fail");
}

/** How many of `values` the output of a failed assertion holds, in any case. */
export function leaked(printed: string, values: readonly string[]): number {
  const text = printed.toUpperCase();
  return values.filter((value) => value.length > 0 && text.includes(value.toUpperCase())).length;
}
