// SPDX-License-Identifier: AGPL-3.0-only
// The setup, sign-in and settings forms, read and checked without a database.
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CHANGE_PASSWORD_ERRORS,
  errorKey,
  isEmail,
  isPasswordLength,
  LOCKOUT_ERRORS,
  readAssignmentForm,
  readChangePasswordForm,
  readLockoutForm,
  readPersonForm,
  readSetupForm,
  readSignInForm,
  readSiteForm,
  readUnlockForm,
  SETUP_ERRORS,
  TEAM_DONE,
  TEAM_ERRORS,
} from "../../lib/forms";
import { PASSWORD_LENGTH } from "../../lib/password";

const CODE = "ABCDE-FGHJK-MNPQR-STVWX-Z0123";

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

const marco = {
  code: CODE,
  name: " Marco ",
  email: " Marco@Bottega-Esempio.example ",
  password: "una password lunga",
  confirm: "una password lunga",
};

describe("setup form", () => {
  it("is read with the name trimmed and the address in lowercase", () => {
    expect(readSetupForm(form(marco))).toEqual({
      ok: true,
      value: {
        code: CODE,
        name: "Marco",
        email: "marco@bottega-esempio.example",
        password: "una password lunga",
      },
    });
  });

  it("names the first problem, in the order of the form", () => {
    const problem = (changes: Record<string, string>) => {
      const read = readSetupForm(form({ ...marco, ...changes }));
      return read.ok ? undefined : read.error;
    };
    expect(problem({ code: "ABCDE" })).toBe("code");
    expect(problem({ code: "ABCDE-FGHJK-MNPQR-STVWX-Z012I" })).toBe("code");
    expect(problem({ name: "   " })).toBe("name");
    expect(problem({ name: "M".repeat(201) })).toBe("name");
    expect(problem({ email: "marco" })).toBe("email");
    expect(problem({ email: "marco@bottega" })).toBe("email");
    expect(problem({ email: "mar co@bottega-esempio.example" })).toBe("email");
    expect(problem({ password: "short", confirm: "short" })).toBe("password");
    const long = "p".repeat(129);
    expect(problem({ password: long, confirm: long })).toBe("password");
    expect(problem({ confirm: "una password diversa" })).toBe("confirm");
    expect(problem({ code: "", name: "" })).toBe("code");
    expect(readSetupForm(new FormData())).toEqual({ ok: false, error: "code" });
  });

  it("shows only reasons it knows, never text from the address bar", () => {
    expect(errorKey(SETUP_ERRORS, "confirm")).toBe("confirm");
    for (const value of [undefined, "", "<script>", ["code"], "toString", "credentials"]) {
      expect(errorKey(SETUP_ERRORS, value)).toBeUndefined();
    }
  });
});

describe("address rule", () => {
  // Better Auth refuses these at sign-in (z.email() in signInEmail): the setup
  // page must refuse them too, before it spends the install code.
  const refusedBySignIn = [
    "marco@bottega_esempio.example",
    "marco@bottega-esempio.e",
    "marco..rossi@bottega-esempio.example",
    ".marco@bottega-esempio.example",
    "marco@-bottega.example",
    'marco"@bottega-esempio.example',
    "marco@bottega-esempio.ex-ample",
  ];
  const accepted = [
    "marco@bottega-esempio.example",
    "marco.rossi+torino@bottega-esempio.example",
    "giulia@milano.bottega-esempio.example",
  ];

  it("is Better Auth's own: the same zod version and the same answers", () => {
    const fromHere = createRequire(import.meta.url);
    const fromBetterAuth = createRequire(fromHere.resolve("better-auth"));
    const theirs = fromBetterAuth("zod") as typeof import("zod");
    expect((fromBetterAuth("zod/package.json") as { version: string }).version).toBe(
      (fromHere("zod/package.json") as { version: string }).version,
    );
    for (const address of [...refusedBySignIn, ...accepted]) {
      expect(isEmail(address), address).toBe(theirs.z.email().safeParse(address).success);
      expect(isEmail(address), address).toBe(z.email().safeParse(address).success);
    }
  });

  it("refuses at setup every address sign-in would refuse", () => {
    for (const email of refusedBySignIn) {
      const read = readSetupForm(form({ ...marco, email }));
      expect(read.ok ? undefined : read.error, email).toBe("email");
    }
    for (const email of accepted)
      expect(readSetupForm(form({ ...marco, email })).ok, email).toBe(true);
    expect(isEmail(`${"m".repeat(64)}@${"b".repeat(185)}.example`)).toBe(false);
  });
});

describe("password length", () => {
  it("is counted in UTF-16 code units, as Better Auth counts it", () => {
    expect(PASSWORD_LENGTH).toEqual({ min: 12, max: 128 });
    const cases: [string, boolean][] = [
      ["p".repeat(11), false],
      ["p".repeat(12), true],
      ["p".repeat(128), true],
      ["p".repeat(129), false],
      // "é" as one code point: 1 unit each.
      ["\u00e9".repeat(11), false],
      ["\u00e9".repeat(12), true],
      ["\u00e9".repeat(128), true],
      ["\u00e9".repeat(129), false],
      // "e" + combining acute: 2 units for what reads as one letter.
      ["e\u0301".repeat(6), true],
      [`${"e\u0301".repeat(5)}e`, false],
      // An emoji outside the Basic Multilingual Plane: 2 units each.
      [`${"\u{1F9F5}".repeat(5)}p`, false],
      ["\u{1F9F5}".repeat(6), true],
      ["\u{1F9F5}".repeat(64), true],
      [`${"\u{1F9F5}".repeat(64)}p`, false],
    ];
    for (const [password, ok] of cases) {
      expect(isPasswordLength(password), `${password.length} units`).toBe(ok);
      const read = readSetupForm(form({ ...marco, password, confirm: password }));
      expect(read.ok ? "ok" : read.error, `${password.length} units`).toBe(ok ? "ok" : "password");
    }
  });
});

describe("sign-in form", () => {
  it("is read with the address in lowercase, or refused as a whole", () => {
    expect(
      readSignInForm(form({ email: " Marco@Bottega-Esempio.example", password: "x" })),
    ).toEqual({ email: "marco@bottega-esempio.example", password: "x" });
    expect(readSignInForm(form({ email: "marco", password: "x" }))).toBeUndefined();
    expect(readSignInForm(form({ email: "marco@bottega-esempio.example" }))).toBeUndefined();
    expect(
      readSignInForm(form({ email: "marco@bottega-esempio.example", password: "p".repeat(129) })),
    ).toBeUndefined();
  });
});

describe("team forms", () => {
  const MILANO = "6f1c2a52-8d4b-4c1e-9f3a-0b7d5e2c4a10";
  const TORINO = "0a9e8d7c-6b5a-4f3e-8d2c-1b0a9f8e7d6c";
  const GIULIA = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f";

  it("read a site and a person with their names trimmed and the address in lowercase", () => {
    expect(readSiteForm(form({ name: "  Milano " }))).toEqual({
      ok: true,
      value: { name: "Milano" },
    });
    expect(readSiteForm(form({ name: "   " }))).toEqual({ ok: false, error: "name" });
    expect(
      readPersonForm(
        form({
          name: " Giulia ",
          email: " Giulia@Bottega-Esempio.example ",
          password: "una password lunga",
          confirm: "una password lunga",
        }),
      ),
    ).toEqual({
      ok: true,
      value: {
        name: "Giulia",
        email: "giulia@bottega-esempio.example",
        password: "una password lunga",
      },
    });
    const giulia = {
      name: "Giulia",
      email: "giulia@bottega-esempio.example",
      password: "una password lunga",
      confirm: "una password lunga",
    };
    for (const [change, error] of [
      [{ name: "" }, "name"],
      [{ email: "giulia" }, "email"],
      [{ password: "corta", confirm: "corta" }, "password"],
      [{ confirm: "un'altra password" }, "confirm"],
    ] as const) {
      expect(readPersonForm(form({ ...giulia, ...change }))).toEqual({ ok: false, error });
    }
  });

  it("read the roles or sites of a person as uuids, none checked included, and refuse anything else", () => {
    const data = form({ person: GIULIA.toUpperCase() });
    data.append("site", MILANO);
    data.append("site", TORINO.toUpperCase());
    expect(readAssignmentForm(data, "site")).toEqual({
      ok: true,
      value: { person: GIULIA, ids: [MILANO, TORINO] },
    });
    // The roles of the form are not its sites.
    expect(readAssignmentForm(data, "role")).toEqual({
      ok: true,
      value: { person: GIULIA, ids: [] },
    });
    const bad = form({ person: GIULIA });
    bad.append("role", "owner");
    expect(readAssignmentForm(bad, "role")).toEqual({ ok: false, error: "choice" });
    expect(readAssignmentForm(form({ person: "giulia" }), "role")).toEqual({
      ok: false,
      error: "choice",
    });
  });

  it("show only answers they know, never text from the address bar", () => {
    expect(errorKey(TEAM_DONE, "roles")).toBe("roles");
    expect(errorKey(TEAM_ERRORS, "denied")).toBe("denied");
    expect(errorKey(TEAM_ERRORS, "<script>")).toBeUndefined();
    expect(errorKey(TEAM_DONE, ["roles"])).toBeUndefined();
  });
});

describe("change-password form", () => {
  const good = {
    current: "la password di prima",
    password: "una password nuova lunga",
    confirm: "una password nuova lunga",
  };

  it("reads the current password and the new one, unchanged", () => {
    const read = readChangePasswordForm(form(good));
    expect(read.ok).toBe(true);
    expect(read.ok && read.value.password === good.password, "new password kept").toBe(true);
    expect(read.ok && read.value.current === good.current, "current password kept").toBe(true);
  });

  it("names the first problem, in the order of the form, and only known reasons", () => {
    const cases: Record<string, string>[] = [
      { ...good, current: "" },
      { ...good, current: "x".repeat(PASSWORD_LENGTH.max + 1) },
      { ...good, password: "short", confirm: "short" },
      { ...good, confirm: "another password" },
    ];
    expect(
      cases.map((each) => {
        const read = readChangePasswordForm(form(each));
        return read.ok ? "ok" : read.error;
      }),
    ).toEqual(["current", "current", "password", "confirm"]);
    expect(errorKey(CHANGE_PASSWORD_ERRORS, "locked")).toBe("locked");
    expect(errorKey(CHANGE_PASSWORD_ERRORS, "<b>")).toBeUndefined();
  });
});

describe("lockout forms", () => {
  it("read whole numbers within the bounds, and nothing else", () => {
    expect(
      readLockoutForm(form({ maxFailures: "5", windowMinutes: "15", lockMinutes: "30" })),
    ).toEqual({ maxFailures: 5, windowMinutes: 15, lockMinutes: 30 });
    const refused = [
      { maxFailures: "2", windowMinutes: "15", lockMinutes: "15" },
      { maxFailures: "5", windowMinutes: "61", lockMinutes: "15" },
      { maxFailures: "5", windowMinutes: "15", lockMinutes: "4" },
      { maxFailures: "5.0", windowMinutes: "15", lockMinutes: "15" },
      { maxFailures: " 5", windowMinutes: "15", lockMinutes: "15" },
      { maxFailures: "1e1", windowMinutes: "15", lockMinutes: "15" },
      { maxFailures: "5", windowMinutes: "", lockMinutes: "15" },
    ];
    expect(refused.map((each) => readLockoutForm(form(each)) === undefined)).toEqual(
      refused.map(() => true),
    );
    expect(errorKey(LOCKOUT_ERRORS, "bounds")).toBe("bounds");
  });

  it("read the account to unlock only as a uuid", () => {
    expect(readUnlockForm(form({ user: "0A2B3C4D-1111-4222-8333-444455556666" }))).toBe(
      "0a2b3c4d-1111-4222-8333-444455556666",
    );
    expect(readUnlockForm(form({ user: "not an id" }))).toBeUndefined();
    expect(readUnlockForm(form({}))).toBeUndefined();
  });
});
