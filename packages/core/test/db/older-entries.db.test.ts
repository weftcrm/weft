// SPDX-License-Identifier: AGPL-3.0-only
// What the older entries of a plugin (cards, actions, flows, events) may reach (0141): the
// records and the consent of their contact alone, no write after the session ended, and receipts
// that say nothing of a value. The database starts before 0141. Synthetic data only.
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  addContactActivity,
  answerConsent,
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createPrivatePluginPackage,
  createSite,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installPlugin,
  installPrivatePlugin,
  issueConsent,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  loadPrivatePlugin,
  MIGRATOR_ROLE,
  mergeContacts,
  type PluginContextTarget,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  readPluginRecord,
  readPluginSeries,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import {
  liveConsent,
  type PluginRecordWrite,
  pluginNumber,
  setPluginAnchor,
  undoPluginRecord,
  writePluginRecord,
} from "../../src/plugin-context.ts";
import { pluginFlow } from "../../src/plugin-runner/flow.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import { RECORD_MUTANTS } from "./older-entries.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

// These limits only end a test that hangs. A slow machine must not decide a result.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
const PLUGIN = "com.example.visits";
const SHEETS = "com.example.sheets";
const NOTE = "visits.note";
const STEP = "visits.step";
const ALL = ["record_key", "label", "value", "version"] as const;
const PROOF = "courses.proof";
const DENIED = { status: "denied" };
const company = randomUUID();
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trust = parsePrivateTrustConfig(
  encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  }),
);
let db: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let other: pg.Client;
let owner: WebActor;
let site: string;
let plugin: string;
/** A keyed write from before 0141. */
let old: { contact: string; write: PluginRecordWrite; digest: Buffer };

const actor = async (id: string): Promise<WebActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(db, id) },
});
const person = (name = "Anna") =>
  createContact(business, company, owner, { kind: "person", name, siteId: site });

/** One ordinary context of a contact. */
async function job(contact: string, viewer = owner) {
  await admin.query("update weft.plugin_contexts set expires_at=clock_timestamp()");
  const where: PluginContextTarget = {
    companyId: company,
    actor: viewer,
    pluginId: PLUGIN,
    operation: "core.plugin.records@1",
    targetId: contact,
  };
  const token = await issuePluginContext(business, where);
  if (!token) throw Error("missing context");
  return {
    read: (key: string, resource = STEP) =>
      readPluginRecord(business, where, token, resource, key, ALL),
    series: () => readPluginSeries(business, where, token, STEP, "run_"),
    write: (options: PluginRecordWrite) => writePluginRecord(business, where, token, options),
    undo: (recordKey: string, factId: string) =>
      undoPluginRecord(business, where, token, { resource: NOTE, recordKey, factId }),
    number: (recordId: string) =>
      pluginNumber(business, where, token, true, {
        series: "ticket",
        resource: NOTE,
        recordId,
        idempotencyKey: randomUUID(),
      }),
    anchor: (id: string) =>
      setPluginAnchor(business, where, token, { source: "activity", id, type: "consult" }),
    consent: (subject?: string) =>
      liveConsent(business, where, token, "suggestions", undefined, subject),
  };
}
const note = (recordKey: string, value: unknown = "first", key?: string): PluginRecordWrite => ({
  op: "create",
  resource: NOTE,
  recordKey,
  fields: { label: "Note", value },
  ...(key && { idempotencyKey: key }),
});
const step = (recordKey: string, subjects: string[]): PluginRecordWrite => ({
  op: "create",
  resource: STEP,
  recordKey,
  fields: { label: "Step", value: "kept" },
  policy: { subjects, origin: "plugin", label: "operational" },
});
const change = (recordKey: string): PluginRecordWrite => ({
  op: "update",
  resource: STEP,
  recordKey,
  expectedVersion: 1,
  fields: { value: "changed" },
});
const people = (op: "link" | "unlink", recordKey: string, subject: string, expectedVersion = 1) =>
  ({ op, resource: STEP, recordKey, expectedVersion, fields: { subject } }) as const;
/** The yes of a contact on a link, which writes the records of the proof and of the state. */
async function agree(subject: string) {
  const issued = await issueConsent(business, company, owner, {
    subject,
    plugin,
    purpose: "suggestions",
    channel: "link",
    role: "self",
    review: false,
  });
  if (!issued || !("token" in issued)) throw Error("no consent link");
  expect(await answerConsent(business, company, issued.token, { choice: "yes" })).toBeTruthy();
}
const receipts = async (key: string) =>
  (
    await admin.query<{ contact: string | null; salt: string; input_hash: Buffer }>(
      "select contact,salt,input_hash from weft.plugin_write_receipts where idempotency_key=$1",
      [key],
    )
  ).rows;

beforeAll(async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  db = await createTestDatabase({ migrate: false });
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  await migrate(
    migrator,
    migrations,
    migrations.findIndex((m) => m.name === "0141_older_plugin_entries"),
  );
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  other = await db.connect("admin");
  const runtime = db.pool(RUNTIME_ROLE);
  const hash = async () => "hash-of-the-fixture-password";
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, owner.id, [site]);
  const card = sampleConsentCard();
  const grant = (resource: string) => [
    { resource, op: "read", fields: [...ALL] },
    { resource, op: "create", fields: ["record_key", "label", "value"] },
    { resource, op: "update", fields: ["label", "value"] },
  ];
  const manifest = {
    ...card,
    id: PLUGIN,
    data: {
      ...card.data,
      adds: {
        recordTypes: [NOTE],
        companyRecordTypes: [...card.data.adds.companyRecordTypes, STEP],
        numberSeries: ["ticket"],
        sequenceTypes: ["consult"],
      },
      grants: [
        ...grant(NOTE),
        ...grant(STEP),
        { resource: STEP, op: "link", fields: ["subject"] },
        { resource: PROOF, op: "read", fields: [...ALL] },
      ],
    },
  };
  expect(await installPlugin(business, company, owner, JSON.stringify(manifest))).toEqual({
    answer: "installed",
  });
  plugin = (await admin.query("select id from weft.plugins where plugin_id=$1", [PLUGIN])).rows[0]
    .id;
  const contact = await person("Before");
  const write = note("before", "kept", randomUUID());
  expect((await (await job(contact)).write(write)).status).toBe("saved");
  const digest = (
    await admin.query<{ input_hash: Buffer }>("select input_hash from weft.plugin_write_receipts")
  ).rows[0]?.input_hash;
  if (!digest) throw Error("missing receipt");
  old = { contact, write, digest };
  await migrate(migrator, migrations);
  await applyMutant(admin, RECORD_MUTANTS, process.env.WEFT_RECORD_MUTANT);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
});

it("keeps the company records of another contact out of an ordinary context", async () => {
  const [mine, theirs] = [await person(), await person("Bruno")];
  await (await job(theirs)).write(step("run_1", [theirs]));
  const here = await job(mine);
  expect(await here.read("run_1"), "read").toEqual(DENIED);
  expect(await here.write(change("run_1")), "write").toEqual(DENIED);
  expect(await here.write(people("link", "run_1", mine)), "link").toEqual(DENIED);
  // The same answer as for a key that nobody used, except for a create: the key stays taken.
  expect(await here.write(step("run_1", [mine]))).toEqual(DENIED);
  expect(await here.series()).toMatchObject({ status: "ok", items: [] });
  expect(await (await job(theirs)).read("run_1")).toMatchObject({ status: "ok" });
});

it("keeps a shared record, and one of a contact that was merged", async () => {
  const [mine, theirs, gone] = [await person(), await person("Bruno"), await person("Anna B")];
  await (await job(theirs)).write(step("run_2", [mine, theirs]));
  await (await job(gone)).write(step("run_3", [gone]));
  await mergeContacts(business, company, owner, mine, gone);
  const here = await job(mine);
  for (const key of ["run_2", "run_3"]) {
    expect(await here.read(key), "read").toMatchObject({ status: "ok", record: { value: "kept" } });
    expect(await here.write(change(key)), "write").toMatchObject({ status: "saved", version: 2 });
  }
  await admin.query(
    `update weft.record_subjects s set ended_at=clock_timestamp() from weft.plugin_company_records d
      where d.id=s.record_id and d.record_key='run_2' and s.subject_id=$1`,
    [mine],
  );
  expect(await here.read("run_2"), "ended").toEqual(DENIED);
});

it("tells the consent of its own contact only", async () => {
  const both = [await person(), await person("Bruno")];
  for (const subject of both) await agree(subject);
  const here = await job(both[0] ?? "");
  expect(await here.consent()).toBe("yes");
  expect(await here.consent(both[0])).toBe("yes");
  expect(await here.consent(both[1]), "other contact").toBeNull();
});

it("names another contact only for a person who may write on it, and does not say if it exists", async () => {
  const south = await createSite(business, company, owner, "South");
  await setPersonSites(business, company, owner, owner.id, [site, south]);
  const mine = await person();
  const theirs = await createContact(business, company, owner, {
    kind: "person",
    name: "Bruno",
    siteId: south,
  });
  await (await job(mine)).write(step("open_1", [mine]));
  await (await job(mine)).write(step("open_2", [mine, theirs]));
  const tries = (subject: string, tag: string) =>
    [
      ["link, old version", people("link", "open_1", subject, 9)],
      ["link", people("link", "open_1", subject)],
      ["unlink, old version", people("unlink", "open_2", subject, 9)],
      ["unlink", people("unlink", "open_2", subject)],
      ["create", step(`made_${tag}`, [mine, subject])],
    ] as const;
  await setPersonSites(business, company, owner, owner.id, [site]);
  try {
    const here = await job(mine);
    for (const [name, write] of tries(theirs, "a"))
      expect(await here.write(write), name).toEqual(DENIED);
    for (const [name, write] of tries(randomUUID(), "b"))
      expect(await here.write(write), `${name}, nobody`).toEqual(DENIED);
  } finally {
    await setPersonSites(business, company, owner, owner.id, [site, south]);
  }
  // The right was the only thing that was missing.
  const here = await job(mine);
  const answers = [];
  for (const [, write] of tries(theirs, "a")) answers.push((await here.write(write)).status);
  expect(answers).toEqual(["version_conflict", "saved", "version_conflict", "saved", "saved"]);
});

it("reads nothing of a contact that it linked", async () => {
  const [mine, theirs] = [await person(), await person("Bruno")];
  await agree(theirs);
  const there = await job(theirs);
  await there.write(step("run_own", [theirs]));
  const proof = (
    await admin.query<{ record_key: string }>(
      `select d.record_key from weft.plugin_company_records d join weft.record_subjects s
         on s.record_id=d.id where d.resource=$1 and s.subject_id=$2`,
      [PROOF, theirs],
    )
  ).rows[0]?.record_key as string;
  const all = async (where: typeof there) => [
    (await where.read("run_own")).status,
    (await where.read(proof, PROOF)).status,
    await where.consent(theirs),
  ];
  expect(await all(there)).toEqual(["ok", "ok", "yes"]);
  const here = await job(mine);
  await here.write(step("run_both", [mine]));
  expect(await here.write(people("link", "run_both", theirs))).toMatchObject({ status: "saved" });
  expect(await all(here), "linked").toEqual(["denied", "denied", null]);
  const series = await here.series();
  expect(series.status === "ok" && series.items.map((item) => item.record_key)).toEqual([
    "run_both",
  ]);
});

/** Waits until a statement waits for another one, or until `answer` came first. */
async function waits(answer: Promise<unknown>) {
  let ended = false;
  answer.finally(() => {
    ended = true;
  });
  for (const last = Date.now() + 20_000; !ended && Date.now() < last; ) {
    const found = await admin.query(
      `select from pg_stat_activity where datname=current_database()
        and wait_event_type='Lock' and cardinality(pg_blocking_pids(pid))>0`,
    );
    if (found.rowCount) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

/** The confirmation of the survey of a contact, in a signed package with a flow. */
async function survey(contact: string, viewer: WebActor) {
  const manifest = JSON.parse(
    readFileSync(new URL("../../../../examples/workshop/manifest.json", import.meta.url), "utf8"),
  );
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      // The files of its screens are not here, and a flow needs none.
      files: { "manifest.json": JSON.stringify({ ...manifest, id: SHEETS, screens: undefined }) },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!seen.ok) throw Error(JSON.stringify(seen));
  await installPrivatePlugin(business, company, owner, raw, seen.preview.consentDigest, { trust });
  const loaded = await loadPrivatePlugin(jobs, company, SHEETS, null, { trust });
  if (loaded?.answer !== "verified") throw Error("unverified");
  const target = { slot: "contact.detail.tab", contact };
  const call = (data: object) =>
    pluginFlow(
      business,
      jobs,
      company,
      viewer,
      SHEETS,
      { generation: loaded.revision, target, ...data },
      { trust },
    );
  const opened = await call({ phase: "open" });
  if (opened.status !== "ok") throw Error(JSON.stringify(opened));
  return () =>
    call({
      phase: "confirm",
      stamp: opened.stamp,
      mode: opened.mode,
      values: { width: 42, finish: "oak", code: "S" },
      decisions: { code: { action: "include" } },
      request: randomUUID(),
    });
}

const entries = ["note", "undo", "step", "number", "anchor", "flow"] as const;
/** One write of each older entry, and what it changes in the database. */
async function prepared(entry: (typeof entries)[number]) {
  const contact = await person();
  const viewer = await actor(owner.id);
  const key = `r-${randomUUID()}`;
  const here = await job(contact, viewer);
  const count = async (sql: string, values: unknown[]) =>
    Number((await admin.query(`select count(*) n from ${sql}`, values)).rows[0].n);
  const session = viewer.credential.session;
  switch (entry) {
    case "note":
      return {
        session,
        run: () => here.write(note(key, "first", randomUUID())),
        saved: () => count("weft.plugin_data where record_key=$1", [key]),
      };
    case "undo": {
      await here.write(note(key));
      const made = await here.write({ ...note(key, "second"), op: "update", expectedVersion: 1 });
      if (made.status !== "saved") throw Error(JSON.stringify(made));
      return {
        session,
        run: () => here.undo(key, made.factId),
        saved: () => count("weft.plugin_data where record_key=$1 and version=3", [key]),
      };
    }
    case "step":
      return {
        session,
        run: () => here.write(step(key, [contact])),
        saved: () => count("weft.plugin_company_records where record_key=$1", [key]),
      };
    case "number":
      await here.write(note(key));
      return {
        session,
        run: () => here.number(key),
        saved: () => count("weft.plugin_numbers where record_key=$1", [key]),
      };
    case "anchor": {
      await addContactActivity(business, company, owner, contact, {
        kind: "meeting",
        title: "Visit",
        localTime: "2054-03-30T10:00",
        assignee: null,
      });
      const { id } = (
        await admin.query("select id from weft.activities where contact_id=$1", [contact])
      ).rows[0];
      return {
        session,
        run: () => here.anchor(id),
        saved: () =>
          count("weft.activities where id=$1 and sequence_metadata->>'type'='consult'", [id]),
      };
    }
    case "flow":
      return {
        session,
        run: await survey(contact, viewer),
        saved: () => count("weft.plugin_sheets where subject_id=$1", [contact]),
      };
  }
}

it.each(entries)("saves no %s after the session ended", async (entry) => {
  const { session, run, saved } = await prepared(entry);
  await other.query("begin");
  try {
    await other.query("delete from weft_auth.sessions where token=$1", [session]);
    const answer = run().catch((error: { code?: string }) => error.code);
    await waits(answer);
    await other.query("commit");
    await answer;
    expect(await saved(), "saved").toBe(0);
  } finally {
    await other.query("rollback");
  }
});

it.each(entries)("takes the team before the session for a %s", async (entry) => {
  const { session, run, saved } = await prepared(entry);
  await other.query("begin");
  try {
    await other.query("select set_config('weft.company_id',$1,true)", [company]);
    await other.query("select weft.lock_team($1)", [company]);
    const answer = run();
    expect(await waits(answer)).toBe(true);
    // Whoever ends the session now does not wait for this write.
    const free = admin.query(
      "select from weft_auth.sessions where token=$1 for update skip locked",
      [session],
    );
    expect((await free).rowCount, "session free").toBe(1);
    await other.query("commit");
    await answer;
    expect(await saved()).toBe(1);
  } finally {
    await other.query("rollback");
  }
});

it("recognises a repeated write from before the update, and one from after", async () => {
  const key = old.write.idempotencyKey ?? "";
  const [before] = await receipts(key);
  expect(before?.input_hash.equals(old.digest), "old digest").toBe(false);
  expect(before?.contact).toBeNull();
  const here = await job(old.contact);
  expect(await here.write(old.write), "old repeat").toMatchObject({ status: "replayed" });
  expect(await here.write({ ...old.write, fields: { label: "Note", value: "other" } })).toEqual({
    status: "idempotency_conflict",
  });
  const again = note("after", "kept", randomUUID());
  expect(await here.write(again)).toMatchObject({ status: "saved" });
  expect(await here.write(again), "new repeat").toMatchObject({ status: "replayed" });
  expect(await here.write({ ...again, fields: { label: "Note", value: "other" } })).toEqual({
    status: "idempotency_conflict",
  });
  const update = { ...note("after", "next", randomUUID()), op: "update", expectedVersion: 1 };
  expect(await here.write(update as PluginRecordWrite)).toMatchObject({ status: "saved" });
  const rows = [
    ...(await receipts(again.idempotencyKey ?? "")),
    ...(await receipts(update.idempotencyKey ?? "")),
  ];
  expect(rows.map((row) => row.contact)).toEqual([old.contact, old.contact]);
  // Each row has a salt of its own, and the digest from before is inside the new one.
  expect(new Set([before, ...rows].map((row) => row?.salt)).size, "salts").toBe(3);
  const salt = Buffer.from(before?.salt.replaceAll("-", "") ?? "", "hex");
  expect(before?.input_hash).toEqual(createHash("sha256").update(salt).update(old.digest).digest());
});

it("forgets the receipts of a contact with the contact", async () => {
  const [gone, absorbed, stays] = [await person(), await person("Anna B"), await person("Carlo")];
  const keys = [randomUUID(), randomUUID(), randomUUID()] as const;
  await (await job(gone)).write(note("one", 1, keys[0]));
  await (await job(absorbed)).write(note("two", 2, keys[1]));
  await (await job(stays)).write(note("three", 3, keys[2]));
  await mergeContacts(business, company, owner, gone, absorbed);
  // The last step of `weft.erase_subject`.
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await admin.query("update weft.contacts set erased_at=clock_timestamp() where id=$1", [gone]);
  expect(await receipts(keys[0]), "own").toEqual([]);
  expect(await receipts(keys[1]), "merged").toEqual([]);
  // Nobody knows whose the old receipts are, so they go too.
  expect(await receipts(old.write.idempotencyKey ?? ""), "old").toEqual([]);
  expect(await receipts(keys[2])).toHaveLength(1);
  // Without its receipt a repeated write still writes nothing.
  expect(await (await job(old.contact)).write(old.write)).toEqual({ status: "record_exists" });
});
