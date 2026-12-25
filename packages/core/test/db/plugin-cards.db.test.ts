// SPDX-License-Identifier: AGPL-3.0-only
// The two changes of the cards on installations that exist: the lists of what a plugin reads and
// writes, and the description of the export in a file. People and shop are fictional.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { checkManifestJson, type PluginManifest } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { asViewer, createContact } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createOwner,
  createSite,
  installOfficialPlugin,
  installPlugin,
  issueInstallCode,
  JOBS_ROLE,
  listPlugins,
  loadOfficialPlugin,
  personRights,
  RUNTIME_ROLE,
  restorePlugin,
  withCompany,
} from "../../src/index.ts";
import {
  createPrivatePluginPackage,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  parsePrivateTrustConfig,
} from "../../src/plugin-integrity/private.ts";
import { sha256 } from "../../src/plugin-runner/artefact-store.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { installPrivatePlugin } from "../../src/plugins.ts";
import type { ExportedPluginType } from "../../src/rights.ts";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

vi.mock("../../src/plugin-runner/gate.ts", { spy: true });

const company = randomUUID();
const EMAIL = "com.weft.email";
const BEDS = "com.example.beds";
const BED = "beds.bed";
let db: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let site: string;

const said = (en: string, it = en) => ({ en, it });

beforeAll(async () => {
  vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
  db = await createTestDatabase();
  const runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const id = await createOwner(
    runtime,
    company,
    { code: await issueInstallCode(runtime, company), name: "Marco", email: "marco@example.test" },
    async () => "hash-of-the-fixture-password",
  );
  owner = {
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  };
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  site = await createSite(business, company, owner, "Milano");
}, 90_000);
afterAll(async () => db?.drop());

async function released(folder: string): Promise<PluginManifest> {
  const path = new URL(`../../../../plugins/${folder}/release/manifest.json`, import.meta.url);
  const checked = checkManifestJson(await readFile(path, "utf8"));
  if (!checked.ok) throw Error(folder);
  return JSON.parse(JSON.stringify(checked.manifest));
}
/** The card of the release before the lists. */
async function before(folder: string) {
  const { data, ...card } = await released(folder);
  const { touches, ...rest } = data;
  expect(touches).toBeDefined();
  return { ...card, data: rest };
}
/** As the version of that time stored it. */
async function stored(card: object) {
  const { rows } = await asViewer(business, company, owner, (client) =>
    client.query("select weft.plugin_install($1,true) as answer", [JSON.stringify(card)]),
  );
  expect(rows).toEqual([{ answer: "installed" }]);
}
const row = async (id: string) =>
  (await admin.query("select id,state,manifest from weft.plugins where plugin_id=$1", [id]))
    .rows[0];
const change = (operation: "enable" | "disable" | "uninstall", id: string) =>
  changePlugin(business, company, owner, operation, id);

it("keeps an official plugin that is on, with its keys, when only the lists are new", async () => {
  // Email answers in the conversations, so they come first.
  await stored(await before("conversations"));
  const old = await before("email");
  await stored(old);
  const { id } = await row(EMAIL);
  await admin.query(
    `insert into weft.connector_keys(company_id,plugin,connector,id,origin,key_id,sealed)
     values ($1,$2,'conversation_mail',$3,'https://mail.example.test',$4,$5)`,
    [company, id, randomUUID(), "a".repeat(32), Buffer.alloc(40)],
  );
  const load = () => loadOfficialPlugin(jobs, company, EMAIL, "weft");
  // The runner compares this card with the installed one, so it is the installed one.
  expect(await load()).toMatchObject({ answer: "verified", manifest: old });
  expect(await installOfficialPlugin(business, company, owner, EMAIL)).toEqual({
    answer: "unchanged",
  });
  expect(
    await installPlugin(business, company, owner, JSON.stringify(await released("email"))),
  ).toEqual({ answer: "unchanged" });
  expect(await row(EMAIL)).toEqual({ id, state: "enabled", manifest: old });
  expect(
    (await admin.query("select 1 from weft.connector_keys where plugin=$1", [id])).rowCount,
  ).toBe(1);

  // Off, on again, and by the catalogue too.
  expect(await change("disable", EMAIL)).toEqual({ answer: "disabled" });
  expect(await change("enable", EMAIL)).toEqual({ answer: "enabled" });
  expect(await change("disable", EMAIL)).toEqual({ answer: "disabled" });
  expect(await installOfficialPlugin(business, company, owner, EMAIL)).toEqual({
    answer: "enabled",
  });
  expect(await row(EMAIL)).toEqual({ id, state: "enabled", manifest: old });
  expect(
    (await admin.query("select 1 from weft.connector_keys where plugin=$1", [id])).rowCount,
  ).toBe(1);

  // Removed and put back, it takes the card of this release.
  expect(await change("uninstall", EMAIL)).toEqual({ answer: "uninstalled" });
  expect(await installOfficialPlugin(business, company, owner, EMAIL)).toEqual({
    answer: "restored",
  });
  expect(await row(EMAIL)).toMatchObject({ id, manifest: await released("email") });
  expect(await load()).toMatchObject({ answer: "verified" });
}, 60_000);

it("answers release_mismatch when anything else changed with the lists", async () => {
  const card = await before("google-calendar");
  const id = card.id;
  await stored(card);
  const touches = { reads: ["contacts"], writes: [], outside: [] };
  const grant = { resource: "core.contact", op: "read", fields: ["name"] };
  const [first, ...others] = card.connectors;
  for (const [name, changed] of [
    ["a grant", { ...card, data: { ...card.data, touches, grants: [grant] } }],
    ["a grant without the lists", { ...card, data: { ...card.data, grants: [grant] } }],
    [
      "a limit",
      {
        ...card,
        data: { ...card.data, touches },
        connectors: [{ ...first, maxBodyKb: 63 }, ...others],
      },
    ],
    [
      "an order",
      {
        ...card,
        connectors: [{ ...first, methods: [...(first?.methods ?? [])].reverse() }, ...others],
      },
    ],
    ["a version", { ...card, version: "0.0.9", data: { ...card.data, touches } }],
  ] as const) {
    if (JSON.stringify(changed) === JSON.stringify(card)) continue;
    await admin.query("update weft.plugins set manifest=$2, state='enabled' where plugin_id=$1", [
      id,
      JSON.stringify(changed),
    ]);
    const refused = { answer: "release_mismatch" };
    expect(await loadOfficialPlugin(jobs, company, id, "weft"), name).toEqual(refused);
    expect(await installOfficialPlugin(business, company, owner, id), name).toEqual(refused);
    await change("disable", id);
    expect(await change("enable", id), name).toEqual(refused);
  }
  // Other lists alone are not another release.
  await admin.query("update weft.plugins set manifest=$2 where plugin_id=$1", [
    id,
    JSON.stringify({ ...card, data: { ...card.data, touches } }),
  ]);
  expect(await change("enable", id)).toEqual({ answer: "enabled" });
}, 60_000);

const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trust = parsePrivateTrustConfig(
  encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  }),
);
const width = { path: "firstWidth", name: said("Width"), unit: "cm" };
const beds = {
  version: 1,
  words: { width: said("Width"), bed: said("Bed for two") },
  records: [
    {
      resource: BED,
      title: "bed",
      owner: "first",
      fields: [
        { ...width, name: "width" },
        { path: "secondWidth", name: "width", unit: "cm", owner: "second" },
      ],
      withheld: [
        { path: "first", as: "technical" },
        { path: "second", as: "technical" },
      ],
      kept: said("The guarantee lasts two years."),
    },
  ],
};
const inCard = {
  version: 1,
  records: [
    {
      ...beds.records[0],
      title: beds.words.bed,
      fields: beds.records[0]?.fields.map((field) => ({ ...field, name: beds.words.width })),
    },
  ],
};

function bedCard(version: string, data: object) {
  const { data: sample, ...card } = sampleConsentCard();
  return {
    ...card,
    id: BEDS,
    publisher: "bottega",
    version,
    data: { ...sample, adds: { ...sample.adds, recordTypes: [BED] }, ...data },
  };
}
async function install(version: string, how: { text?: string; data?: object }, accept = false) {
  const data = how.text
    ? { personExportFile: { file: "./person-export.json", digest: sha256(how.text) } }
    : (how.data ?? {});
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: {
        "manifest.json": JSON.stringify(bedCard(version, data)),
        ...(how.text && { "person-export.json": how.text }),
      },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const previous = (
    await listPlugins(business, company, owner, { comparePermissions: true })
  )?.find((plugin) => plugin.plugin_id === BEDS)?.privatePackage?.comparisonManifest;
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en", { previous: () => previous });
  if (!seen.ok) throw Error(JSON.stringify(seen));
  const { answer } = await installPrivatePlugin(
    business,
    company,
    owner,
    raw,
    seen.preview.consentDigest,
    { trust, acceptWeakerErasure: accept },
  );
  return { answer, weaker: seen.preview.erasureWeaker ?? false };
}
async function bed(value: object, ...people: string[]) {
  const { rows } = await admin.query<{ id: string }>(
    `insert into weft.plugin_data(company_id,plugin,resource,record_key,label,value,contact_id)
     values ($1,(select id from weft.plugins where plugin_id=$2),$3,gen_random_uuid(),'Bed',$4,$5) returning id`,
    [company, BEDS, BED, JSON.stringify(value), people[0]],
  );
  for (const person of people)
    await admin.query(
      `insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       values ($1,'plugin',$2,$3,'plugin','restricted',true) on conflict do nothing`,
      [company, rows[0]?.id, person],
    );
}
async function exported(subject: string) {
  const result = await personRights(business, company, owner, subject, "export");
  if (!result || !("data" in result)) throw Error("no export");
  const { plugins } = result.data as { plugins: ExportedPluginType[] };
  return {
    review: result.review,
    type: plugins.find(({ type }) => type === BED),
    all: JSON.stringify(plugins),
  };
}
const person = (name: string) =>
  createContact(business, company, owner, { kind: "person", name, siteId: site });

it("brings a private plugin from no description to its file, and keeps the words with the records", async () => {
  expect(await install("1.0.0", {})).toMatchObject({ answer: "installed" });
  const [anna, bruno] = [await person("Anna"), await person("Bruno")];
  await bed({ first: anna, second: bruno, firstWidth: 81, secondWidth: 97 }, anna, bruno);
  // Without a description the record waits for a person, as before.
  expect(await exported(anna)).toMatchObject({
    review: true,
    type: { check: true, entry: null, records: [] },
  });

  const text = JSON.stringify(beds);
  expect(await install("1.1.0", { text })).toEqual({ answer: "upgraded", weaker: false });
  const hers = await exported(anna);
  expect(hers).toMatchObject({
    review: false,
    type: { check: false, damaged: false, records: [{ groups: [[{ f: 0, v: 81 }]] }] },
  });
  expect(hers.type?.entry).toEqual(inCard.records[0]);
  const his = await exported(bruno);
  expect(his.type?.records).toEqual([{ groups: [[{ f: 1, v: 97 }]], company: [] }]);
  expect(hers.all).not.toContain("97");
  expect(his.all).not.toContain("81");

  // A row with a value of an older version, which the description does not name.
  const carla = await person("Carla");
  await bed({ first: carla, firstWidth: 80, oldShape: "OLD" }, carla);
  const old = await exported(carla);
  expect(old).toMatchObject({ review: true, type: { check: true, records: [] } });
  expect(old.all).not.toContain("OLD");

  // The same words from the file to the card and back show the same.
  expect(await install("1.2.0", { data: { personExport: inCard } })).toEqual({
    answer: "upgraded",
    weaker: false,
  });
  expect((await exported(anna)).type).toEqual(hers.type);
  expect(await install("1.3.0", { text })).toEqual({ answer: "upgraded", weaker: false });

  // One field less asks the owner, also when only the file changed.
  const less = {
    ...beds,
    records: beds.records.map((r) => ({ ...r, fields: r.fields.slice(0, 1) })),
  };
  expect(await install("1.4.0", { text: JSON.stringify(less) })).toEqual({
    answer: "erasure_review",
    weaker: true,
  });
  expect((await exported(bruno)).type).toEqual(his.type);
  // Two updates in one transaction: the first shows less, the second erases less. What the first
  // one left of the acceptance is not for the second.
  const kept = await admin.query(
    "select to_jsonb(k) as pkg from weft.private_plugin_packages k where plugin_id=$1",
    [BEDS],
  );
  const { pkg } = kept.rows[0];
  const lessText = JSON.stringify(less);
  const file = { file: "./person-export.json", digest: sha256(lessText) };
  const shorter = {
    ...pkg,
    version: "1.3.1",
    manifest: {
      ...pkg.manifest,
      version: "1.3.1",
      data: {
        ...pkg.manifest.data,
        personExportFile: file,
        purposeErasure: { version: 1, records: [] },
      },
    },
    digests: { ...pkg.digests, "person-export.json": file.digest },
    person_export: lessText,
    package_digest: "1".repeat(64),
  };
  const { purposeErasure: _, ...rest } = shorter.manifest.data;
  const weaker = {
    ...shorter,
    version: "1.3.2",
    manifest: { ...shorter.manifest, version: "1.3.2", data: rest },
    package_digest: "2".repeat(64),
  };
  await expect(
    asViewer(business, company, owner, async (client) => {
      const upgrade = async (from: string, to: object) =>
        (await client.query("select weft.plugin_upgrade($1,$2,$3) as answer", [BEDS, from, to]))
          .rows[0].answer;
      await client.query("select weft.accept_weaker_erasure($1)", [BEDS]);
      expect(await upgrade(pkg.package_digest, shorter)).toBe("upgraded");
      await upgrade(shorter.package_digest, weaker);
    }),
  ).rejects.toMatchObject({ code: "WPE01" });
  expect(await install("1.4.0", { text: JSON.stringify(less) }, true)).toEqual({
    answer: "upgraded",
    weaker: true,
  });
  expect((await exported(bruno)).review).toBe(true);
  // One acceptance covers the two guards of one update, and no second change.
  const spend = (...guards: string[]) =>
    asViewer(business, company, owner, async (client) => {
      await client.query("select weft.accept_weaker_erasure($1)", [BEDS]);
      const { rows } = await client.query("select pg_current_xact_id()::text as xact");
      return rows[0].xact as string;
    }).then(async (xact) => {
      await admin.query("begin");
      try {
        await admin.query(
          "update weft.purpose_weaker_accepts set xact=pg_current_xact_id(), spent=null where xact=$1::xid8",
          [xact],
        );
        const answers: boolean[] = [];
        for (const guard of guards)
          answers.push(
            (
              await admin.query("select weft.purpose_weaker_spend($1,$2,$3) as ok", [
                company,
                BEDS,
                guard,
              ])
            ).rows[0].ok,
          );
        return answers;
      } finally {
        await admin.query("rollback");
      }
    });
  expect(await spend("card", "package", "card", "package")).toEqual([true, true, false, false]);
  expect(await spend("package", "package", "card", "card")).toEqual([true, false, true, false]);
  const digest = async () =>
    (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === BEDS)?.privatePackage
      ?.package_digest as string;
  expect(await restorePlugin(business, company, owner, BEDS, await digest(), { trust })).toEqual({
    answer: "restored",
  });
  expect((await exported(bruno)).type).toEqual(his.type);

  // Off or removed, its records are still exported with their words.
  expect(await change("disable", BEDS)).toEqual({ answer: "disabled" });
  expect((await exported(anna)).type).toEqual(hers.type);
  expect(await change("uninstall", BEDS)).toEqual({ answer: "uninstalled" });
  expect((await exported(anna)).type).toEqual(hers.type);
}, 90_000);

it("sends the export to a person when the kept text is not the signed one", async () => {
  const who = await person("Dario");
  await bed({ first: who, firstWidth: 82 }, who);
  expect((await exported(who)).review).toBe(false);
  const altered = JSON.stringify({ ...beds, more: 1 });
  // The table refuses it, so the damage goes under its constraint.
  await expect(
    admin.query("update weft.private_plugin_packages set person_export=$1", [altered]),
  ).rejects.toMatchObject({ code: "23514" });
  await admin.query("begin");
  try {
    await admin.query("set local session_replication_role = replica");
    await admin.query(
      "alter table weft.private_plugin_packages drop constraint private_plugin_packages_person_export_check",
    );
    await admin.query("commit");
    for (const kept of [altered, "not json", null]) {
      await admin.query("begin");
      await admin.query("set local session_replication_role = replica");
      await admin.query("update weft.private_plugin_packages set person_export=$1", [kept]);
      await admin.query("commit");
      expect(await exported(who)).toMatchObject({
        review: true,
        type: { check: true, damaged: true, entry: null, records: [] },
      });
    }
  } finally {
    await admin.query("rollback");
  }
}, 60_000);

it("erases the description with the records, 30 days after the removal", async () => {
  await admin.query(
    "update weft.plugins set retain_until=now()-interval '1 second' where plugin_id=$1",
    [BEDS],
  );
  await withCompany(jobs, company, (client) => client.query("select weft.sweep_plugins()"));
  for (const table of ["plugins", "private_plugin_packages"])
    expect(
      (await admin.query(`select 1 from weft.${table} where plugin_id=$1`, [BEDS])).rowCount,
    ).toBe(0);
  expect(
    (await admin.query("select 1 from weft.plugin_data where resource=$1", [BED])).rowCount,
  ).toBe(0);
});
