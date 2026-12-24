// SPDX-License-Identifier: AGPL-3.0-only
// The size of a plugin card: 128 KiB, the same on every way in and out. Synthetic data only.
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { checkManifestJson, MAX_MANIFEST_BYTES } from "@weft/plugin-manifest";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createOwner,
  createPrivatePluginPackage,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  listConnectors,
  listPlugins,
  loadPrivatePlugin,
  parsePrivateTrustConfig,
  pluginSlot,
  RUNTIME_ROLE,
  restorePlugin,
  selectRegime,
  VENDITE_ID,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { largeCard } from "./large-card.ts";
import { CARD_MUTANTS } from "./larger-card.mutants.ts";
import { applyMutant } from "./record-permission.mutants.ts";

const company = randomUUID();
const PLUGIN = "com.example.shelves";
const SLOT = "contact.detail.tab";
const LIMIT = 128 * 1024;
const SMALL = 48 * 1024;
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
let owner: WebActor;
let vaultKey: string | undefined;
let barrier: MockInstance<typeof gate.targetBarrierStatus>;

beforeAll(async () => {
  vaultKey = process.env.WEFT_VAULT_KEY;
  process.env.WEFT_VAULT_KEY = "7".repeat(64);
  barrier = vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  db = await createTestDatabase();
  const runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  const id = await createOwner(
    runtime,
    company,
    { code, name: "Marta", email: "marta@example.test" },
    async () => "hash-of-the-fixture-password",
  );
  const session = await openFullSession(db, id);
  owner = { kind: "user", id, credential: { kind: "web", session } };
  await installOfficialPlugin(business, company, owner, "com.weft.tax-it");
  await installOfficialPlugin(business, company, owner, VENDITE_ID);
  await selectRegime(business, company, owner, "it");
  await applyMutant(admin, CARD_MUTANTS, process.env.WEFT_RECORD_MUTANT);
}, 120_000);

afterAll(async () => {
  if (vaultKey === undefined) delete process.env.WEFT_VAULT_KEY;
  else process.env.WEFT_VAULT_KEY = vaultKey;
  barrier?.mockRestore();
  await db?.drop();
});

beforeEach(async () => {
  await admin.query("delete from weft.plugins where plugin_id like 'com.example.%'");
});

const signed = (text: string) =>
  JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: { "manifest.json": text, "schemas/shelf.json": "{}" },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
async function install(text: string) {
  const raw = signed(text);
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!seen.ok) return seen;
  // A refusal of the table is an answer here, not the end of the test.
  return installPrivatePlugin(business, company, owner, raw, seen.preview.consentDigest, {
    trust,
  }).catch((error: Error) => error.message);
}
const json = (bytes: number, version?: string) => JSON.stringify(largeCard(bytes, version));
const state = async () =>
  (
    await admin.query(
      `select p.state, p.integrity_failed, k.version, octet_length(k.manifest_text) as bytes
       from weft.plugins p join weft.private_plugin_packages k on k.plugin=p.id where p.plugin_id=$1`,
      [PLUGIN],
    )
  ).rows[0];
const load = () => loadPrivatePlugin(jobs, company, PLUGIN, "bottega", { trust });

it("has the same limit in the code and in the database", async () => {
  const found = await admin.query("select weft.plugin_card_bytes() as bytes");
  expect([MAX_MANIFEST_BYTES, found.rows[0].bytes], "limit").toEqual([LIMIT, LIMIT]);
});

it("installs, reads and updates a card of exactly 128 KiB", async () => {
  // The file leaves out empty lists, so the checked copy is longer than the limit.
  expect(await install(json(LIMIT)), "install").toEqual({ answer: "installed" });
  expect(await state()).toMatchObject({ state: "enabled", bytes: LIMIT });
  const listed = (await listPlugins(business, company, owner, { checkManifests: true }))?.find(
    (p) => p.plugin_id === PLUGIN,
  );
  expect(listed).toMatchObject({ state: "enabled", version: "1.0.0" });
  expect(listed?.manifestIssue).toBeUndefined();
  expect((await pluginSlot(business, company, owner, SLOT)).map((p) => p.plugin_id)).toEqual([
    PLUGIN,
  ]);
  expect(await listConnectors({ business, companyId: company, actor: owner })).toMatchObject([
    { plugin: PLUGIN, connector: "timber", enabled: true },
  ]);
  expect(await load()).toMatchObject({ answer: "verified" });

  // An update keeps the whole previous package beside the new one, and it can come back.
  await admin.query("delete from weft.plugins where plugin_id=$1", [PLUGIN]);
  expect(await install(json(SMALL))).toEqual({ answer: "installed" });
  expect(await install(json(LIMIT, "1.1.0"))).toEqual({ answer: "upgraded" });
  expect(await install(json(LIMIT, "1.2.0"))).toEqual({ answer: "upgraded" });
  const digest = (await listPlugins(business, company, owner))?.find((p) => p.plugin_id === PLUGIN)
    ?.privatePackage?.package_digest;
  expect(await restorePlugin(business, company, owner, PLUGIN, digest ?? "", { trust })).toEqual({
    answer: "restored",
  });
  expect(await state()).toMatchObject({ state: "enabled", version: "1.1.0", bytes: LIMIT });
  expect(await load()).toMatchObject({ answer: "verified" });

  await admin.query("delete from weft.plugins where plugin_id=$1", [PLUGIN]);
  expect(await installPlugin(business, company, owner, json(LIMIT)), "unsigned").toEqual({
    answer: "installed",
  });
});

it("refuses one byte more on every way into the database", async () => {
  expect(() => signed(json(LIMIT + 1))).toThrow("Manifest is invalid");
  // A package made by hand, with a file that is one byte too long.
  const raw = JSON.parse(signed(json(LIMIT)));
  expect(
    inspectPrivatePluginPackage(
      JSON.stringify({ ...raw, manifest: `${raw.manifest} ` }),
      company,
      trust,
      "en",
    ),
  ).toEqual({ ok: false, answer: "private_package_invalid" });
  const longer = Buffer.from(`${raw.manifest} `).toString("base64");
  expect(
    inspectPrivatePluginPackage(
      JSON.stringify({ ...raw, files: { ...raw.files, "manifest.json": longer } }),
      company,
      trust,
      "en",
    ),
  ).toEqual({ ok: false, answer: "private_package_invalid" });
  expect(await installPlugin(business, company, owner, json(LIMIT + 1))).toMatchObject({
    answer: "manifest",
    refusal: { issues: [{ code: "size", path: "manifest" }] },
  });

  // The database refuses by itself, whatever the caller checked.
  const checked = checkManifestJson(json(SMALL));
  if (!checked.ok) throw Error("fixture");
  const card = JSON.stringify(checked.manifest);
  const zero = "0".repeat(64);
  const direct = (p_card: string, text: string) =>
    asViewer(business, company, owner, async (client) => {
      const { rows } = await client.query(
        `select weft.plugin_private_install($1,true,$2,'{}',$3,$3,null,'automatic','{}',$3) as answer`,
        [p_card, text, zero],
      );
      return rows[0].answer;
    }).catch((error: Error) => error.message);
  expect(await direct(card, card.padEnd(LIMIT + 1)), "signed text").toBe("invalid");
  expect(await direct(card.padEnd(2 * LIMIT + 1), card), "signed card").toBe("invalid");
  expect(
    await asViewer(business, company, owner, async (client) => {
      const { rows } = await client.query("select weft.plugin_install($1,true) as answer", [
        card.padEnd(2 * LIMIT + 1),
      ]);
      return rows[0].answer;
    }),
    "card",
  ).toBe("invalid");
  expect(
    (await admin.query("select from weft.plugins where plugin_id=$1", [PLUGIN])).rowCount,
  ).toBe(0);
  expect(await direct(card.padEnd(2 * LIMIT), card.padEnd(LIMIT))).toBe("installed");
  const stored = admin
    .query("update weft.private_plugin_packages set manifest_text=$2 where plugin_id=$1", [
      PLUGIN,
      card.padEnd(LIMIT + 1),
    ])
    .then(
      () => "stored",
      (error: { constraint?: string }) => error.constraint,
    );
  expect(await stored, "stored text").toBe("private_plugin_packages_manifest_text_check");
});

it("reads a stored card up to twice the limit and withholds a larger one", async () => {
  expect(await install(json(SMALL))).toEqual({ answer: "installed" });
  const { rows } = await admin.query(
    'select octet_length((manifest || \'{"unknown":""}\')::text) as bytes from weft.plugins where plugin_id=$1',
    [PLUGIN],
  );
  const grow = (bytes: number) =>
    admin.query(
      "update weft.plugins set manifest = manifest || jsonb_build_object('unknown', repeat('x',$2)) where plugin_id=$1",
      [PLUGIN, bytes - rows[0].bytes],
    );
  const read = (id: string | null, slot: string | null) =>
    asViewer(business, company, owner, async (client) => {
      const found = await client.query(
        `select manifest is not null as readable, too_large from weft.plugin_cards_for_reload($1,$2,$3)
         where plugin_id=$4`,
        [id, slot, [SLOT], PLUGIN],
      );
      return found.rows;
    });
  const connectors = () =>
    asViewer(business, company, owner, async (client) => {
      const found = await client.query("select connector from weft.connector_cards(null,null)");
      return found.rows.map((row) => row.connector);
    });
  await grow(2 * LIMIT);
  const readable = [{ readable: true, too_large: false }];
  expect(await read(null, null), "list").toEqual(readable);
  expect(await read(null, SLOT), "page").toEqual(readable);
  expect(await read(PLUGIN, null), "one").toEqual(readable);
  expect(await connectors(), "connector").toEqual(["timber"]);
  await grow(2 * LIMIT + 1);
  const withheld = [{ readable: false, too_large: true }];
  expect(await read(null, null), "list beyond").toEqual(withheld);
  expect(await read(null, SLOT), "page beyond").toEqual(withheld);
  expect(await read(PLUGIN, null), "one beyond").toEqual(withheld);
  expect(await connectors(), "connector beyond").toEqual([]);
});

it("keeps the installed version when the database is not upgraded yet", async () => {
  expect(await install(json(SMALL))).toEqual({ answer: "installed" });
  const intact = await state();
  const table = "weft.private_plugin_packages";
  const check = "private_plugin_packages_manifest_text_check";
  const limit = (bytes: string) =>
    admin.query(
      `alter table ${table} drop constraint ${check}, add constraint ${check}
       check (octet_length(manifest_text) between 2 and ${bytes})`,
    );
  await limit("65536");
  try {
    expect(await install(json(LIMIT, "1.1.0"))).toEqual({ answer: "invalid" });
    expect(await state()).toEqual(intact);
  } finally {
    await limit("weft.plugin_card_bytes()");
  }
});

it("lets a version that cannot read a card refuse it and change nothing", async () => {
  // What the code before 0132 does when its own limit refuses the stored text.
  const job = async () => {
    const live = await admin.query(
      "select context_revision r from weft.plugins where plugin_id=$1",
      [PLUGIN],
    );
    await withCompany(jobs, company, (client) =>
      client.query("select weft.plugin_private_quarantine($1,'bottega',$2)", [
        PLUGIN,
        live.rows[0].r,
      ]),
    );
  };
  const person = () =>
    asViewer(business, company, owner, async (client) => {
      const { rows } = await client.query(
        "select weft.plugin_private_refuse($1,'bottega',true) as answer",
        [PLUGIN],
      );
      return rows[0].answer;
    });
  expect(await install(json(64 * 1024 + 1))).toEqual({ answer: "installed" });
  const intact = await state();
  expect(intact).toMatchObject({ state: "enabled", integrity_failed: false });
  await job();
  expect(await state(), "older job").toEqual(intact);
  expect(await person(), "older person").toBe("engine_mismatch");
  expect(await state()).toEqual(intact);
  expect(await load()).toMatchObject({ answer: "verified" });

  // This version can read it, so a damaged card still turns the plugin off.
  await admin.query(
    "update weft.private_plugin_packages set manifest_text=manifest_text||' ' where plugin_id=$1",
    [PLUGIN],
  );
  expect(await load()).toEqual({ answer: "integrity_mismatch" });
  expect(await state(), "damaged").toMatchObject({ state: "disabled", integrity_failed: true });
  expect(await changePlugin(business, company, owner, "enable", PLUGIN, { trust })).toEqual({
    answer: "integrity_mismatch",
  });

  // Every version can read 64 KiB: there the older code keeps its judgement.
  await admin.query("delete from weft.plugins where plugin_id=$1", [PLUGIN]);
  expect(await install(json(64 * 1024))).toEqual({ answer: "installed" });
  await job();
  expect(await state(), "small").toMatchObject({ state: "disabled", integrity_failed: true });
});
