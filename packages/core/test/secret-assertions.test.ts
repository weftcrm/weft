// SPDX-License-Identifier: AGPL-3.0-only
// How the tests of the second factor check secrets (S07): a key, a recovery
// code, a ticket, a cookie or a session token reaches the matcher only as a
// boolean, a count or a fixed label, never as a value. A failing assertion then
// prints the label and "true"/"false", and the CI log keeps no credential. This
// file fails the branch on purpose, with sentinel values, and checks what the
// error would print. The tests of password reset (S08) follow the same rule for
// a reset token, a link, a mail body and a session: the last block fails their
// assertions on purpose, with a real token, link and mail.
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  normalizeResetToken,
  passwordResetMail,
  resetLink,
  resetLinkKey,
  resetToken,
} from "../src/index.ts";

const SENTINEL: Readonly<Record<"key" | "code" | "ticket" | "cookie", string>> = Object.freeze({
  key: "SENT INEL KEYA BCDE FGHI JKLM NOPQ RSTU",
  code: "SNTL-0123-4567-89AB",
  ticket: "sentinel-ticket-0123456789abcdef",
  cookie: "weft.session_token=sentinel-cookie-0123456789",
});

/** Everything a failed assertion carries that a reporter may print. */
function printed(run: () => void): string {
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

describe("secret assertions", () => {
  it("print a fixed label and a boolean when they fail, never the secret", () => {
    const page = `<p data-secret="key">${SENTINEL.key}</p><li>${SENTINEL.code}</li>`;
    const outputs = [
      printed(() => expect(page.includes(SENTINEL.key), "the page holds no key").toBe(false)),
      printed(() => expect(page.includes(SENTINEL.code), "the page holds no code").toBe(false)),
      printed(() =>
        expect(SENTINEL.ticket === "another ticket", "the same ticket comes back").toBe(true),
      ),
      printed(() =>
        expect(SENTINEL.cookie.startsWith("weft.enrolment="), "the cookie keeps the offer").toBe(
          true,
        ),
      ),
      printed(() => expect([SENTINEL.code, SENTINEL.key].length, "how many codes").toBe(10)),
    ];
    for (const output of outputs) {
      for (const value of Object.values(SENTINEL)) {
        expect(output.includes(value), "a failing assertion printed a sentinel").toBe(false);
      }
    }
    expect(outputs[0]).toContain("the page holds no key");
  });

  it("would print the secret if the value itself went to the matcher: the form the tests avoid", () => {
    const page = `<li>${SENTINEL.code}</li>`;
    const naive = printed(() => expect(page).not.toContain(SENTINEL.code));
    expect(naive.includes(SENTINEL.code), "the naive form prints the code").toBe(true);
    const equal = printed(() => expect(SENTINEL.ticket).toBe("another ticket"));
    expect(equal.includes(SENTINEL.ticket), "the naive form prints the ticket").toBe(true);
  });
});

describe("reset assertions", () => {
  const token = resetToken(resetLinkKey(randomBytes(32).toString("base64url")), randomUUID());
  const link = resetLink("https://example.test/reset-password", token);
  const mail = passwordResetMail("giulia@example.test", "it", link);
  const session = { id: randomUUID(), token: randomBytes(24).toString("base64url") };
  const payloads = [token, token.slice(4), link, mail.text, session.token];

  it("print a fixed label and a boolean when they fail, never a token, a link, a mail body or a session", () => {
    const outputs = [
      printed(() => expect(mail.text.includes(link), "mail carries the link").toBe(false)),
      printed(() => expect(/Cambia|cambiare/.test(mail.text), "mail in Italian").toBe(false)),
      printed(() => expect(normalizeResetToken(token) === undefined, "near miss 0").toBe(true)),
      printed(() => expect(link.includes(token), "token kept").toBe(false)),
      printed(() =>
        expect(session === null || session === undefined, "the old session is closed").toBe(true),
      ),
      printed(() => expect([mail.text, link].length, "mails").toBe(0)),
    ];
    for (const [index, output] of outputs.entries()) {
      expect(
        payloads.some((value) => output.includes(value)),
        `failing assertion ${index} printed a payload`,
      ).toBe(false);
    }
    expect(outputs[0]?.includes("mail carries the link"), "the label is printed").toBe(true);
  });

  it("would print the payload if it went to the matcher: the forms the S08 tests no longer use", () => {
    const body = printed(() => expect(mail.text).toMatch(/nothing like this/));
    expect(body.includes(link), "a body matcher prints the link").toBe(true);
    const absent = printed(() => expect(session).toBeNull());
    expect(absent.includes(session.token), "an absence matcher prints the session").toBe(true);
    const near = printed(() => expect(normalizeResetToken(token)).toBeUndefined());
    expect(near.includes(token), "an undefined matcher prints the token").toBe(true);
  });
});
