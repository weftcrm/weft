// SPDX-License-Identifier: AGPL-3.0-only
// Appearance on PostgreSQL (slice S24b). Marco, the owner, applies the ready
// theme Warm ("Caldo") and everyone in the company sees it; Giulia applies a
// theme once Marco gives her the owner role. A theme whose colour fails the
// contrast check is refused by the function and by the table itself, whoever
// writes it. Luca switches to dark and turns single-key shortcuts off, for
// himself only. Another company sees no row of either. The database's copy of
// the validator gives the same answers as packages/theme.
import { randomUUID } from "node:crypto";
import { derive, failures, PRESETS, SWATCHES, ThemeInputError, themeTokens } from "@weft/theme";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import { asViewer } from "../../src/contacts.ts";
import {
  ADDRESS_GRANTS,
  APPOINTMENT_GRANTS,
  BULK_STATUS_GRANT,
  CATALOG_GRANTS,
  CONFIRMATION_GRANTS,
  CONTACT_REPORT_GRANTS,
  CONTACT_VALUE_GRANTS,
  CONVERSATION_QUEUE_GRANTS,
  CREDENTIAL_GRANTS,
  DEAL_GRANTS,
  DETAILS_GRANTS,
  DIRECTORY_GRANT,
  HANDOVER_GRANTS,
  HISTORY_GRANT,
  IMPORT_CREDENTIAL_RUNTIME_GRANTS,
  IMPORT_GRANTS,
  OAUTH_BACKCHANNEL,
  PLUGIN_CARD_GRANTS,
  PLUGIN_GRANTS,
  PUSH_JOBS_GRANTS,
  QUOTE_GRANTS,
  QUOTE_JOBS_GRANTS,
  QUOTE_UPLOAD_GRANTS,
  RECORD_DRAFT_GRANT,
  RECORD_FORM_GRANTS,
  ROOM_GRANTS,
  SITE_BOOKING_GRANTS,
  SITE_HOURS_GRANTS,
  SITE_KEY_GRANTS,
  WHATSAPP_GRANTS,
} from "../../src/grants.ts";
import {
  AppearanceInputError,
  appearanceAvailable,
  BUSINESS_ROLE,
  CONTACT_STATUS_EDITED_REF,
  CompanyThemeDeniedError,
  CompanyThemeStaleError,
  type CompanyThemeValues,
  createOwner,
  createPerson,
  createSite,
  DEFAULT_APPEARANCE,
  INTENDED_GRANTS,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  type PersonActor,
  performAction,
  RUNTIME_ROLE,
  readAppearance,
  readContactStatuses,
  readRecordHistory,
  readRoles,
  runtimeConnectionProblems,
  sessionGrants,
  setCompanyTheme,
  setPersonAppearance,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let admin: pg.Client;
let marco: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let ownerRole: string;
let salesRole: string;
let milano: string;

/** The grants S24b adds; an S24 process does not know them. */
const S24B_GRANTS: Record<string, readonly string[]> = {
  [BUSINESS_ROLE]: [
    "function weft.appearance_for(): EXECUTE",
    "function weft.person_appearance_set(p_mode text, p_single_key boolean): EXECUTE",
    "function weft.company_theme_set(p_call uuid, p_expected_revision uuid, p_accent text, p_label text, p_font text, p_size text, p_radius integer): EXECUTE",
  ],
  [JOBS_ROLE]: [],
  [RUNTIME_ROLE]: [],
};

const WARM = PRESETS.warm;
const INDIGO = PRESETS.indigo;

async function actor(id: string): Promise<PersonActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

async function newCompany(id: string, name: string, owner: string): Promise<PersonActor> {
  await withCompany(runtime, id, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [id, name]),
  );
  const code = await issueInstallCode(runtime, id);
  return actor(
    await createOwner(
      runtime,
      id,
      { code, name: owner, email: `${owner.toLowerCase()}@example.test` },
      passwordHash,
    ),
  );
}

/** The revision of the theme as `person` reads it now. */
async function revision(person: PersonActor): Promise<string | null> {
  return (await readAppearance(business, company, person)).themeRevision;
}

/** `person` applies `values`, made from the theme as they read it now. */
async function apply(person: PersonActor, values: object) {
  return setCompanyTheme(business, company, person, {
    ...(values as CompanyThemeValues),
    expectedRevision: await revision(person),
  });
}

async function stored(id: string): Promise<unknown[]> {
  const result = await admin.query(
    `select accent, label, font, size, radius from weft.company_themes where company_id = $1`,
    [id],
  );
  return result.rows;
}

beforeAll(async () => {
  database = await createTestDatabase({ migrate: false });
  const migrator = await database.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  // A database as S24 left it.
  await migrate(migrator, migrations.slice(0, 28));
  await migrator.end();
  runtime = database.pool(RUNTIME_ROLE);
  business = database.pool(BUSINESS_ROLE);
  admin = await database.connect("admin");
  marco = await newCompany(company, "Bottega Esempio", "Marco");
  milano = await createSite(business, company, marco, "Milano");
  const roles = await readRoles(business, company, marco);
  ownerRole = roles.find((role) => role.readyKey === "owner")?.id ?? "";
  salesRole = roles.find((role) => role.readyKey === "sales")?.id ?? "";
  async function salesperson(name: string): Promise<PersonActor> {
    const id = await createPerson(
      business,
      company,
      marco,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, marco, id, [salesRole]);
    await setPersonSites(business, company, marco, id, [milano]);
    return actor(id);
  }
  giulia = await salesperson("Giulia");
  luca = await salesperson("Luca");
  // Two statuses with the keys of the old palette, as S24 stored them.
  await admin.query(
    `update weft.contact_statuses set colour = 'orange'
      where company_id = $1 and ready_key = 'in_contact'`,
    [company],
  );
});

afterAll(async () => {
  await admin?.end();
  await database?.drop();
});

async function colours(id: string): Promise<Record<string, string>> {
  const result = await admin.query<{ ready_key: string; colour: string }>(
    `select ready_key, colour from weft.contact_statuses
      where company_id = $1 and ready_key is not null order by ready_key`,
    [id],
  );
  return Object.fromEntries(result.rows.map((row) => [row.ready_key, row.colour]));
}

/** The id of the ready status `key` of the company. */
async function readyStatus(key: string): Promise<string> {
  const result = await admin.query<{ id: string }>(
    "select id::text from weft.contact_statuses where company_id = $1 and ready_key = $2",
    [company, key],
  );
  return result.rows[0]?.id ?? "";
}

/** Marco recolours status `id`, as the S24 app and S24b both do. */
async function recolour(id: string, colour: string, label: string | null = null): Promise<void> {
  await performAction(business, {
    companyId: company,
    actor: marco,
    via: "web",
    action: CONTACT_STATUS_EDITED_REF,
    target: { kind: "contact_status", id },
    input: { label, colour },
  });
}

/** Whether Marco may undo the last change of status `id`, and that change. */
async function lastChange(id: string): Promise<{ fact: string; canUndo: boolean }> {
  const history = await readRecordHistory(business, company, marco, "contact_status", id);
  const row = history?.rows[0];
  return { fact: row?.id ?? "", canUndo: row?.canUndo === true };
}

describe("rollout", () => {
  it("keeps an S24 process and its undo working after 0029, and grants the appearance with 0030", async () => {
    // Changes made on S24, with keys of its palette: blue to orange, green to
    // grey, grey to amber, and orange to amber, two colours on S24.
    const fresh = await readyStatus("new");
    const customer = await readyStatus("customer");
    const lost = await readyStatus("lost");
    const inContact = await readyStatus("in_contact");
    await recolour(fresh, "orange");
    await recolour(customer, "grey");
    await recolour(lost, "amber");
    await recolour(inContact, "amber");

    const migrator = await database.connect(MIGRATOR_ROLE);
    const migrations = await loadShippedMigrations();
    await migrate(migrator, migrations.slice(0, 29));
    for (const role of [RUNTIME_ROLE, BUSINESS_ROLE, JOBS_ROLE] as const) {
      const client = await database.connect(role);
      const held = (await sessionGrants(client)).map((grant) => grant.grant).sort();
      const added = S24B_GRANTS[role] ?? [];
      expect(held, role).toEqual(
        [...(INTENDED_GRANTS[role] ?? [])]
          .filter(
            (grant) =>
              grant !== HISTORY_GRANT &&
              !added.includes(grant) &&
              !PLUGIN_GRANTS[role]?.includes(grant) &&
              !CATALOG_GRANTS.includes(grant) &&
              !DEAL_GRANTS.includes(grant) &&
              !QUOTE_GRANTS.includes(grant) &&
              !CONFIRMATION_GRANTS.some((entry) => entry === grant) &&
              !CREDENTIAL_GRANTS.some((entry) => entry === grant) &&
              !QUOTE_JOBS_GRANTS.includes(grant) &&
              !OAUTH_BACKCHANNEL.includes(grant) &&
              !PUSH_JOBS_GRANTS.includes(grant) &&
              !QUOTE_UPLOAD_GRANTS.includes(grant) &&
              !IMPORT_CREDENTIAL_RUNTIME_GRANTS.includes(grant) &&
              !IMPORT_GRANTS.includes(grant) &&
              !HANDOVER_GRANTS.includes(grant) &&
              !CONVERSATION_QUEUE_GRANTS.includes(grant) &&
              !DETAILS_GRANTS.includes(grant) &&
              !PLUGIN_CARD_GRANTS.includes(grant) &&
              !ADDRESS_GRANTS.includes(grant) &&
              !WHATSAPP_GRANTS.includes(grant) &&
              !CONTACT_VALUE_GRANTS.includes(grant) &&
              grant !== RECORD_DRAFT_GRANT &&
              !RECORD_FORM_GRANTS.includes(grant) &&
              grant !== BULK_STATUS_GRANT &&
              !CONTACT_REPORT_GRANTS.includes(grant) &&
              grant !== DIRECTORY_GRANT &&
              !ROOM_GRANTS.includes(grant) &&
              !APPOINTMENT_GRANTS.includes(grant) &&
              !SITE_HOURS_GRANTS.includes(grant) &&
              !SITE_KEY_GRANTS.includes(grant) &&
              !SITE_BOOKING_GRANTS.includes(grant),
          )
          .sort(),
      );
      expect(await runtimeConnectionProblems(client, role), role).toEqual([]);
      await client.end();
    }
    expect(await appearanceAvailable(business, company)).toBe(false);

    // Between 0029 and 0030 the S24 app still runs: its undo is the one it
    // knew. Every change is undoable, orange to amber included, and undoing
    // puts back the key it recorded, grey and orange, never one the S24 app
    // cannot draw.
    const early = await Promise.all([fresh, customer, lost, inContact].map(lastChange));
    expect(early.map((change) => change.canUndo)).toEqual([true, true, true, true]);
    await undoHistory(business, company, marco, "contact_status", lost, early[2]?.fact ?? "");
    await undoHistory(business, company, marco, "contact_status", inContact, early[3]?.fact ?? "");
    expect(await colours(company)).toEqual({
      customer: "grey",
      in_contact: "orange",
      lost: "grey",
      new: "orange",
    });
    // The S24 app still saves a status with a key of its palette, and reads
    // back the key it saved: it knows no other.
    await recolour(inContact, "grey");
    expect(await colours(company)).toEqual({
      customer: "grey",
      in_contact: "grey",
      lost: "grey",
      new: "orange",
    });
    // S24b reads every status with the hue its key became, for its badges and
    // the select of its form.
    const read = await readContactStatuses(business, company, marco);
    expect(Object.fromEntries(read.map((status) => [status.readyKey, status.colour]))).toEqual({
      customer: "gray",
      in_contact: "gray",
      lost: "gray",
      new: "amber",
    });
    for (const id of [fresh, customer, lost, inContact]) {
      expect((await lastChange(id)).canUndo, id).toBe(true);
    }

    await migrate(migrator, migrations);
    await migrator.end();
    expect(await appearanceAvailable(business, company)).toBe(true);
    for (const role of [RUNTIME_ROLE, BUSINESS_ROLE, JOBS_ROLE] as const) {
      const client = await database.connect(role);
      expect(await runtimeConnectionProblems(client, role), role).toEqual([]);
      await client.end();
    }
    // 0030 moved every stored key to the palette of DESIGN.md.
    expect(await colours(company)).toEqual({
      customer: "gray",
      in_contact: "gray",
      lost: "gray",
      new: "amber",
    });
    const palette = await admin.query(
      "select colour from weft_meta.contact_status_colours order by position",
    );
    expect(palette.rows.map((row) => row.colour)).toEqual([
      "gray",
      "blue",
      "indigo",
      "violet",
      "teal",
      "green",
      "amber",
      "red",
    ]);
    const ready = await admin.query(
      "select status_key, colour from weft_meta.ready_contact_statuses order by position",
    );
    expect(ready.rows).toEqual([
      { status_key: "new", colour: "blue" },
      { status_key: "in_contact", colour: "teal" },
      { status_key: "customer", colour: "green" },
      { status_key: "lost", colour: "gray" },
    ]);

    // Nobody changed a status since: every last change is still undoable,
    // those that stored orange and grey, and the undo made before 0030.
    const changes = await Promise.all([fresh, customer, lost, inContact].map(lastChange));
    expect(changes.map((change) => change.canUndo)).toEqual([true, true, true, true]);
    // Undoing after 0030 applies the replaced colour under its key of today.
    await undoHistory(business, company, marco, "contact_status", fresh, changes[0]?.fact ?? "");
    await undoHistory(business, company, marco, "contact_status", lost, changes[2]?.fact ?? "");
    await undoHistory(
      business,
      company,
      marco,
      "contact_status",
      inContact,
      changes[3]?.fact ?? "",
    );
    expect(await colours(company)).toEqual({
      customer: "gray",
      in_contact: "amber",
      lost: "amber",
      new: "blue",
    });
    // A status changed after the change keeps refusing its undo: Marco renames
    // the customers' status, its colour staying.
    await recolour(customer, "gray", "Clienti");
    const renamed = await readRecordHistory(business, company, marco, "contact_status", customer);
    expect(renamed?.rows.map((row) => row.canUndo)).toEqual([true, false]);
  });

  it("migrates again cleanly: a second run applies nothing", async () => {
    const migrator = await database.connect(MIGRATOR_ROLE);
    const before = await admin.query("select count(*)::int as n from weft_meta.schema_migrations");
    const shipped = await loadShippedMigrations();
    await migrate(migrator, shipped);
    await migrator.end();
    const after = await admin.query("select count(*)::int as n from weft_meta.schema_migrations");
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    expect(after.rows[0]?.n).toBe(shipped.length);
  });
});

describe("the database's validator", () => {
  it("gives the same tokens and the same verdict as packages/theme", async () => {
    const colours: string[] = [];
    for (let r = 0; r < 256; r += 51) {
      for (let g = 0; g < 256; g += 85) {
        for (let b = 0; b < 256; b += 85) {
          colours.push(
            `#${[r, g, b]
              .map((v) => v.toString(16).padStart(2, "0"))
              .join("")
              .toUpperCase()}`,
          );
        }
      }
    }
    colours.push(
      ...SWATCHES.map((s) => s.hex),
      "#F2B33D",
      "#966F26",
      "#AE812C",
      "#777777",
      "#F5F5F5",
      "#0A0A0A",
      "#FFFF00",
      "#FF0000",
      "#00FF00",
      "#0000FF",
      "#4F5BD5",
      "#3D4451",
      "#B4532A",
    );
    const labels = ["auto", "white", "dark"] as const;
    const result = await admin.query<{
      accent: string;
      label: (typeof labels)[number];
      tokens: Record<string, [string, string]>;
      failed: number;
    }>(
      `select a as accent, l as label, weft.theme_tokens(a, l) as tokens,
              weft.theme_failure_count(a, l) as failed
         from unnest($1::text[]) a cross join unnest($2::text[]) l`,
      [colours, labels],
    );
    expect(result.rows).toHaveLength(colours.length * 3);
    let passing = 0;
    for (const row of result.rows) {
      const tokens = themeTokens(row.accent, row.label);
      expect({ accent: row.accent, label: row.label, tokens: row.tokens }).toEqual({
        accent: row.accent,
        label: row.label,
        tokens: JSON.parse(JSON.stringify(tokens)),
      });
      expect([row.accent, row.label, row.failed]).toEqual([
        row.accent,
        row.label,
        failures(tokens).length,
      ]);
      if (row.failed === 0) passing += 1;
    }
    // Both verdicts occur in the grid.
    expect(passing).toBeGreaterThan(0);
    expect(passing).toBeLessThan(result.rows.length);
    // The yellow of the warning fails; its two proposals pass.
    const yellow = await admin.query(
      `select weft.theme_failure_count('#F2B33D', 'auto') as yellow,
              weft.theme_failure_count('#966F26', 'white') as darker,
              weft.theme_failure_count('#AE812C', 'dark') as dark_text,
              weft.theme_failure_count('#f2b33d', 'auto') as lower_case,
              weft.theme_failure_count('#4F5BD5', 'black') as bad_label,
              weft.theme_failure_count(null, 'auto') as missing`,
    );
    expect(yellow.rows[0]).toEqual({
      yellow: 2,
      darker: 0,
      dark_text: 0,
      lower_case: -1,
      bad_label: -1,
      missing: -1,
    });
    expect(derive("#F2B33D")["accent/on"]).toEqual(["#1B1B21", "#1B1B21"]);
  }, 60_000);
});

describe("the company theme", () => {
  it("is the ready theme Indigo until someone applies another", async () => {
    expect(await readAppearance(business, company, luca)).toEqual({
      ...DEFAULT_APPEARANCE,
      theme: INDIGO,
    });
    expect((await readAppearance(business, company, marco)).canChangeTheme).toBe(true);
    expect(await stored(company)).toEqual([]);
  });

  it("is applied by the owner, audited with the theme it replaced and the one it applied, and seen by everyone", async () => {
    expect(await apply(marco, WARM)).toEqual(WARM);
    expect(await stored(company)).toEqual([
      { accent: "#B4532A", label: "auto", font: "nunito", size: "large", radius: 10 },
    ]);
    for (const person of [marco, giulia, luca]) {
      expect((await readAppearance(business, company, person)).theme).toEqual(WARM);
    }
    const fact = await admin.query(
      `select f.action_id, f.actor_name, f.target_kind, f.target_id, f.outcome, c.body
         from weft.audit_facts f join weft.audit_content c
           on c.company_id = f.company_id and c.fact_id = f.id
        where f.company_id = $1 and f.action_id = 'core.company_theme.changed'`,
      [company],
    );
    expect(fact.rows).toEqual([
      {
        action_id: "core.company_theme.changed",
        actor_name: marco.id,
        target_kind: "company_theme",
        target_id: company,
        outcome: "succeeded",
        // What the change replaced, then what the write stored, both in the
        // fact of the change itself.
        body: {
          previous: [
            ...["#4F5BD5", "auto", "inter", "normal", "6"],
            ...["#B4532A", "auto", "nunito", "large", "10"],
          ],
        },
      },
    ]);
  });

  it("is refused to a person whose roles do not update it, with the answer of a missing target", async () => {
    expect((await readAppearance(business, company, giulia)).canChangeTheme).toBe(false);
    // The same answer whatever she sends: a colour that fails, a malformed
    // setting, or a valid theme.
    for (const values of [
      INDIGO,
      { ...INDIGO, accent: "#F2B33D" },
      { ...INDIGO, radius: 15 },
      { ...INDIGO, font: "comic-sans" },
    ]) {
      await expect(apply(giulia, values)).rejects.toThrow(CompanyThemeDeniedError);
    }
    // Marco names the theme of another company, which no session of his
    // reaches: the answer is that of a target that does not exist.
    for (const target of [randomUUID(), marco.id]) {
      await expect(
        performAction(business, {
          companyId: company,
          actor: marco,
          via: "web",
          action: "core.company_theme.changed@1",
          target: { kind: "company_theme", id: target },
          input: INDIGO,
        }),
      ).rejects.toMatchObject({ name: "ActionFailedError", cause: { code: "42501" } });
    }
    expect((await readAppearance(business, company, luca)).theme).toEqual(WARM);
  });

  it("refuses a colour that fails the validator in the form, the function and the table", async () => {
    await expect(apply(marco, { ...WARM, accent: "#F2B33D" })).rejects.toThrow(
      new ThemeInputError("contrast"),
    );
    await expect(apply(marco, { ...WARM, radius: 15 })).rejects.toThrow(
      new ThemeInputError("radius"),
    );
    // The function, inside a call admitted for Marco, as a client that skipped
    // the form's check would reach it.
    async function direct(
      values: unknown[],
      expected: string | null | undefined = undefined,
    ): Promise<unknown> {
      const made = expected === undefined ? await revision(marco) : expected;
      return asViewer(business, company, marco, async (client) => {
        const call = randomUUID();
        await client.query("select weft.admit_person_action($1, 1, 'company_theme', $2)", [
          "core.company_theme.changed",
          company,
        ]);
        await client.query(
          `select weft.open_person_attempt($1, 'web', 'core.company_theme.changed', 1,
                                           'company_theme', $2, 'appearance-test', 60)`,
          [call, company],
        );
        await client.query("select weft.company_theme_set($1, $2, $3, $4, $5, $6, $7)", [
          call,
          made,
          ...values,
        ]);
      }).then(
        () => "applied",
        (error: { code?: string }) => error.code,
      );
    }
    expect(await direct(["#F2B33D", "auto", "inter", "normal", 6])).toBe("23514");
    expect(await direct(["#AE812C", "white", "inter", "normal", 6])).toBe("23514");
    expect(await direct(["#b4532a", "auto", "inter", "normal", 6])).toBe("22023");
    expect(await direct(["#B4532A", "auto", "comic-sans", "normal", 6])).toBe("22023");
    expect(await direct(["#B4532A", "auto", "inter", "huge", 6])).toBe("22023");
    expect(await direct(["#B4532A", "auto", "inter", "normal", 15])).toBe("22023");
    expect(await direct(["#B4532A", "auto", "inter", "normal", null])).toBe("22023");
    // The validator takes canonical input only, "#RRGGBB" in capitals: the
    // form and the core canonicalise first (packages/theme, normalizeHex).
    for (const raw of ["#b4532a", " #B4532A ", "#445", "B4532A"]) {
      expect(await direct([raw, "auto", "inter", "normal", 6]), raw).toBe("22023");
      const verdict = await admin.query<{ n: number }>(
        "select weft.theme_failure_count($1, 'auto') as n",
        [raw],
      );
      expect(verdict.rows[0]?.n, raw).toBe(-1);
    }
    // A change made from a theme that is no longer the company's.
    expect(await direct(["#B4532A", "auto", "inter", "normal", 6], randomUUID())).toBe("WFT01");
    expect(await direct(["#B4532A", "auto", "inter", "normal", 6], null)).toBe("WFT01");
    // The table refuses it to anyone, the owner of the schema included.
    for (const role of [MIGRATOR_ROLE, "admin"] as const) {
      const client = role === "admin" ? admin : await database.connect(role);
      const refused = await client
        .query(`update weft.company_themes set accent = '#FFFF00' where company_id = $1`, [company])
        .then(
          () => "applied",
          (error: { code?: string; constraint?: string }) => [error.code, error.constraint],
        );
      if (role === "admin") {
        expect(refused).toEqual(["23514", "company_themes_contrast"]);
      } else {
        // The migrator sees no row without a company: the policy is forced.
        expect(refused).toBe("applied");
        await client.end();
      }
    }
    const inserted = await admin
      .query(
        `insert into weft.company_themes (company_id, accent, label, font, size, radius, updated_by)
         values ($1, '#FFFF00', 'auto', 'inter', 'normal', 6, $2)`,
        [randomUUID(), marco.id],
      )
      .then(
        () => "applied",
        (error: { code?: string; constraint?: string }) => [error.code, error.constraint],
      );
    expect(inserted).toEqual(["23514", "company_themes_contrast"]);
    // The business role writes no table directly.
    const direct2 = await withCompany(business, company, (client) =>
      client.query("update weft.company_themes set radius = 0"),
    ).then(
      () => "applied",
      (error: { code?: string }) => error.code,
    );
    expect(direct2).toBe("42501");
    expect((await readAppearance(business, company, luca)).theme).toEqual(WARM);
  });

  it("is applied by Giulia once Marco gives her the owner role", async () => {
    await setPersonRoles(business, company, marco, giulia.id, [ownerRole]);
    giulia = await actor(giulia.id);
    expect((await readAppearance(business, company, giulia)).canChangeTheme).toBe(true);
    const custom = { accent: "#0F766E", label: "auto", font: "geist", size: "normal", radius: 4 };
    await apply(giulia, custom);
    expect((await readAppearance(business, company, luca)).theme).toEqual(custom);
    await setPersonRoles(business, company, marco, giulia.id, [salesRole]);
    giulia = await actor(giulia.id);
  });

  it("is undone through the record history while it is still the theme the change applied", async () => {
    const history = await readRecordHistory(business, company, marco, "company_theme", company);
    expect(
      history?.rows.map((row) => [row.action, row.outcome, row.canUndo, row.actorName]),
    ).toEqual([
      ["core.company_theme.changed", "succeeded", true, "Giulia"],
      ["core.company_theme.changed", "succeeded", false, "Marco"],
    ]);
    // Who does not read the theme sees no history of it.
    expect(await readRecordHistory(business, company, luca, "company_theme", company)).toBeNull();
    await expect(
      undoHistory(business, company, luca, "company_theme", company, history?.rows[0]?.id ?? ""),
    ).rejects.toThrow();
    await undoHistory(
      business,
      company,
      marco,
      "company_theme",
      company,
      history?.rows[0]?.id ?? "",
    );
    expect((await readAppearance(business, company, luca)).theme).toEqual(WARM);
    const after = await readRecordHistory(business, company, marco, "company_theme", company);
    // The undo is a change of its own, undoable; Giulia's is not any more. The
    // theme is Warm again, as Marco's first change left it, so that change may
    // be undone again too.
    expect(after?.rows.map((row) => [row.canUndo, row.actorName])).toEqual([
      [true, "Marco"],
      [false, "Giulia"],
      [true, "Marco"],
    ]);
    // Back to the default is a change like any other, and undoable.
    await apply(marco, INDIGO);
    expect((await readAppearance(business, company, luca)).theme).toEqual(INDIGO);
    await apply(marco, WARM);
  });

  it("refuses a change made from a theme another owner has changed since", async () => {
    await setPersonRoles(business, company, marco, giulia.id, [ownerRole]);
    giulia = await actor(giulia.id);
    // Both open the editor on Warm: size large, corners 10.
    const seen = await revision(giulia);
    expect(await revision(marco)).toBe(seen);
    // Marco applies size normal; Giulia, still on the Warm she opened,
    // changes the corners only. Her change would put size large back.
    await apply(marco, { ...WARM, size: "normal" });
    await expect(
      setCompanyTheme(business, company, giulia, { ...WARM, radius: 14, expectedRevision: seen }),
    ).rejects.toThrow(CompanyThemeStaleError);
    // A revision that is no revision, or none at all, is refused the same.
    for (const expectedRevision of ["not-a-revision", "", undefined]) {
      await expect(
        setCompanyTheme(business, company, giulia, { ...WARM, radius: 14, expectedRevision }),
      ).rejects.toThrow(CompanyThemeStaleError);
    }
    expect(await stored(company)).toEqual([
      { accent: "#B4532A", label: "auto", font: "nunito", size: "normal", radius: 10 },
    ]);
    // Once she sees Marco's change, hers applies on top of it.
    await apply(giulia, { ...WARM, size: "normal", radius: 14 });
    expect(await stored(company)).toEqual([
      { accent: "#B4532A", label: "auto", font: "nunito", size: "normal", radius: 14 },
    ]);
    // The colour is canonicalised before it reaches the database.
    await apply(marco, { ...WARM, accent: " #b4532a " });
    expect(await stored(company)).toEqual([
      { accent: "#B4532A", label: "auto", font: "nunito", size: "large", radius: 10 },
    ]);
    await setPersonRoles(business, company, marco, giulia.id, [salesRole]);
    giulia = await actor(giulia.id);
  });
});

describe("a person's own appearance", () => {
  it("is changed only by that person, for that person", async () => {
    await setPersonAppearance(business, company, luca, { mode: "dark", singleKey: false });
    expect(await readAppearance(business, company, luca)).toMatchObject({
      mode: "dark",
      singleKey: false,
    });
    expect(await readAppearance(business, company, giulia)).toMatchObject({
      mode: "system",
      singleKey: true,
    });
    expect(await readAppearance(business, company, marco)).toMatchObject({
      mode: "system",
      singleKey: true,
    });
    await setPersonAppearance(business, company, luca, { mode: "light", singleKey: true });
    expect(await readAppearance(business, company, luca)).toMatchObject({
      mode: "light",
      singleKey: true,
    });
    await setPersonAppearance(business, company, luca, { mode: "dark", singleKey: true });
    const rows = await admin.query(
      "select company_id, person, mode, single_key from weft.person_appearance",
    );
    expect(rows.rows).toEqual([
      { company_id: company, person: luca.id, mode: "dark", single_key: true },
    ]);
  });

  it("refuses a value out of range at every boundary", async () => {
    await expect(
      setPersonAppearance(business, company, luca, { mode: "sepia", singleKey: true }),
    ).rejects.toThrow(new AppearanceInputError("mode"));
    await expect(
      setPersonAppearance(business, company, luca, { mode: "dark", singleKey: "no" }),
    ).rejects.toThrow(new AppearanceInputError("singleKey"));
    const cases: (string | boolean | null)[][] = [
      ["sepia", true],
      [null, true],
      ["dark", null],
    ];
    for (const values of cases) {
      const refused = await asViewer(business, company, luca, (client) =>
        client.query("select weft.person_appearance_set($1, $2)", values),
      ).then(
        () => "applied",
        (error: { code?: string }) => error.code,
      );
      expect(refused).toBe("22023");
    }
    const table = await admin
      .query(
        `insert into weft.person_appearance (company_id, person, mode) values ($1, $2, 'sepia')`,
        [company, giulia.id],
      )
      .then(
        () => "applied",
        (error: { code?: string }) => error.code,
      );
    expect(table).toBe("23514");
    const written = await withCompany(business, company, (client) =>
      client.query("update weft.person_appearance set mode = 'light'"),
    ).then(
      () => "applied",
      (error: { code?: string }) => error.code,
    );
    expect(written).toBe("42501");
    expect((await readAppearance(business, company, luca)).mode).toBe("dark");
  });

  it("needs a full session", async () => {
    const refused = await withCompany(business, company, (client) =>
      client.query("select weft.appearance_for()"),
    ).then(
      () => "applied",
      (error: { code?: string }) => error.code,
    );
    expect(refused).toBe("42501");
  });
});

describe("isolation", () => {
  it("keeps both tables under forced row-level security: another company, or none, sees no row", async () => {
    const migrator = await database.connect(MIGRATOR_ROLE);
    for (const table of ["company_themes", "person_appearance"]) {
      const flags = await admin.query<{ enabled: boolean; forced: boolean }>(
        `select relrowsecurity as enabled, relforcerowsecurity as forced
           from pg_class where oid = $1::regclass`,
        [`weft.${table}`],
      );
      expect(flags.rows[0], table).toEqual({ enabled: true, forced: true });
      const another = await migrator.query("begin").then(async () => {
        await migrator.query("select set_config('weft.company_id', $1, true)", [randomUUID()]);
        const rows = await migrator.query(`select * from weft.${table}`);
        await migrator.query("rollback");
        return rows.rowCount;
      });
      expect(another, table).toBe(0);
      const none = await migrator.query(`select * from weft.${table}`);
      expect(none.rowCount, table).toBe(0);
      const mine = await admin.query(`select * from weft.${table} where company_id = $1`, [
        company,
      ]);
      expect(mine.rowCount, table).toBe(1);
    }
    await migrator.end();
  });

  it("keeps the tables and the internal functions out of reach of the runtime, jobs and business roles", async () => {
    const jobs = database.pool(JOBS_ROLE);
    for (const pool of [runtime, jobs, business]) {
      for (const sql of [
        "select * from weft.company_themes",
        "select * from weft.person_appearance",
        "select weft.company_theme_values(gen_random_uuid())",
        "select weft.theme_failure_count('#4F5BD5', 'auto')",
        "select weft.theme_tokens('#4F5BD5', 'auto')",
      ]) {
        const refused = await withCompany(pool, company, (client) => client.query(sql)).then(
          () => "applied",
          (error: { code?: string }) => error.code,
        );
        expect(refused, sql).toBe("42501");
      }
    }
    for (const pool of [runtime, jobs]) {
      const refused = await withCompany(pool, company, (client) =>
        client.query("select weft.appearance_for()"),
      ).then(
        () => "applied",
        (error: { code?: string }) => error.code,
      );
      expect(refused).toBe("42501");
    }
  });
});
