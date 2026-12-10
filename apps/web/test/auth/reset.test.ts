// SPDX-License-Identifier: AGPL-3.0-only
// The forms of a password reset (S08), read and checked without a database,
// and the Referrer-Policy of their pages. A token or a password reaches the
// matcher only as a boolean or a fixed label: a failing test prints neither.
import { describe, expect, it } from "vitest";
import {
  FORGOT_PASSWORD_ERRORS,
  RESET_PASSWORD_ERRORS,
  readForgotPasswordForm,
  readResetPasswordForm,
} from "../../lib/forms";
import { PASSWORD_LENGTH } from "../../lib/password";
import nextConfig from "../../next.config";

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

/** A token of the right shape; no link has it. */
const TOKEN = `wpr_${"x".repeat(43)}`;
const PASSWORD = "una password nuova e lunga";

describe("forgot-password form", () => {
  it("reads the address trimmed and in lowercase, and refuses anything that is not one", () => {
    expect(readForgotPasswordForm(form({ email: " Giulia@Example.Test " }))).toBe(
      "giulia@example.test",
    );
    for (const email of ["", "giulia", "giulia@", `${"a".repeat(250)}@x.it`]) {
      expect(readForgotPasswordForm(form({ email })), email.slice(0, 20)).toBeUndefined();
    }
    expect(readForgotPasswordForm(new FormData())).toBeUndefined();
    expect(FORGOT_PASSWORD_ERRORS).toEqual(["email"]);
  });
});

describe("reset-password form", () => {
  it("reads the token, the password and its repeat, and names the first problem", () => {
    const read = readResetPasswordForm(
      form({ token: ` ${TOKEN} `, password: PASSWORD, confirm: PASSWORD }),
    );
    expect(
      read.ok && read.value.token === TOKEN && read.value.password === PASSWORD,
      "the trimmed token and the password, as typed",
    ).toBe(true);
    const short = "a".repeat(PASSWORD_LENGTH.min - 1);
    const long = "a".repeat(PASSWORD_LENGTH.max + 1);
    const cases: [string, Record<string, string>, string][] = [
      ["no token", { password: PASSWORD, confirm: PASSWORD }, "link"],
      [
        "a short token",
        { token: TOKEN.slice(0, -1), password: PASSWORD, confirm: PASSWORD },
        "link",
      ],
      [
        "another prefix",
        { token: TOKEN.replace("wpr_", "wpx_"), password: PASSWORD, confirm: PASSWORD },
        "link",
      ],
      ["a short password", { token: TOKEN, password: short, confirm: short }, "password"],
      ["a long password", { token: TOKEN, password: long, confirm: long }, "password"],
      ["another repeat", { token: TOKEN, password: PASSWORD, confirm: `${PASSWORD} ` }, "confirm"],
      ["all wrong", { token: "bad", password: short, confirm: "x" }, "link"],
    ];
    for (const [label, fields, error] of cases) {
      const refused = readResetPasswordForm(form(fields));
      expect(!refused.ok && refused.error === error, `${label}: ${error}`).toBe(true);
    }
    expect(RESET_PASSWORD_ERRORS).toEqual(["link", "password", "confirm", "unavailable"]);
  });
});

describe("reset pages", () => {
  it("send no Referer from the forgot-password and reset-password pages", async () => {
    const headers = (await nextConfig.headers?.()) ?? [];
    for (const source of ["/forgot-password", "/reset-password"]) {
      const rule = headers.find((each) => each.source === source);
      expect(rule?.headers, source).toEqual([{ key: "Referrer-Policy", value: "no-referrer" }]);
    }
  });
});
