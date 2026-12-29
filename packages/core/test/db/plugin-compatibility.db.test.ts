// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { withDocument, workshopFiles } from "../../../../examples/workshop/package.ts";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  createContact,
  createPrivatePluginPackage,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  issuePluginContext,
  MIGRATOR_ROLE,
  openPersonalDocument,
  openPluginScreen,
  type PluginContextTarget,
  personalDocumentLive,
  readPluginRecord,
  releasePluginContext,
  runInteractiveOperation,
} from "../../src/index.ts";
import { DOCUMENT_TITLE, documentFile } from "../../src/personal-document.ts";
import * as upgrade from "../../src/plugin-integrity/upgrade.ts";
import { artefactPath, sha256 } from "../../src/plugin-runner/artefact-store.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import * as supervisor from "../../src/plugin-runner/supervisor.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
import {
  FONTS,
  fakeSupervisor,
  interactiveTeam,
  publisher,
  reviewer,
  trust,
  workshopProgram,
} from "./interactive-fixture.ts";

const company = randomUUID();
const pluginId = "com.example.workshop";
const directory = join(import.meta.dirname, "../../../../examples/workshop");

// Keep the plan and the estimate under the same consent. The digest pins every file of
// the 0188 package while the company, keys, signatures and approval window can change.
function sample() {
  const files = withDocument(workshopFiles(directory), directory);
  const card = JSON.parse(files["manifest.json"]);
  for (const action of card.actions)
    if (["workshop.estimate", "workshop.latest"].includes(action.id))
      action.interactive.purpose = "archive";
  card.screens[0].operations.push("workshop.plan@1");
  card.screens[0].consents = ["archive"];
  // Withdrawal must close the ordinary record reader too, before any erasure job runs.
  card.data.consentEvidence.healthPurposes = ["archive"];
  card.data.purposeErasure = {
    version: 1,
    records: [...card.data.adds.recordTypes, ...card.data.adds.companyRecordTypes].map(
      (resource) => ({
        resource,
        purpose: "archive",
        erase: ["workshop.stock", "workshop.fitting", "workshop.sample"].includes(resource)
          ? "none"
          : "record",
      }),
    ),
  };
  files["manifest.json"] = JSON.stringify(card);
  return createPrivatePluginPackage({
    companyId: company,
    files,
    publisherPrivateKey: publisher.privateKey,
    reviewerPrivateKey: reviewer.privateKey,
  });
}

// The engine version is a module constant. Run the same matcher with just that constant
// changed in a temporary copy, so the signed range and the installer both stay intact.
async function engineOne(root: string) {
  const source = await readFile(
    new URL("../../src/plugin-integrity/upgrade.ts", import.meta.url),
    "utf8",
  );
  const file = join(root, "upgrade.ts");
  await writeFile(
    file,
    source.replace(
      `const PLUGIN_ENGINE = "${upgrade.PLUGIN_ENGINE}"`,
      'const PLUGIN_ENGINE = "1.0.0"',
    ),
  );
  const other: typeof upgrade = await import(pathToFileURL(file).href);
  expect(other.PLUGIN_ENGINE).toBe("1.0.0");
  return vi.spyOn(upgrade, "supportsEngine").mockImplementation(other.supportsEngine);
}

let db: TestDatabase;
let store: string;
beforeAll(async () => {
  db = await createTestDatabase({ migrate: false });
  store = await mkdtemp(join(tmpdir(), "weft-compatibility-"));
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
  if (store) await rm(store, { recursive: true, force: true });
});

it("reopens a signed private plugin, its protected estimate and its document from 0188 after migration", async () => {
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  expect((await migrate(migrator, migrations, 188)).applied.at(-1)).toBe("0188_replay_merge_chain");

  const {
    business,
    jobs,
    owner,
    site,
    seller: actor,
    consent,
  } = await interactiveTeam(db, company, pluginId, "archive");
  const contactId = await createContact(business, company, actor, {
    kind: "person",
    name: "Visitor",
    siteId: site,
    source: "walk_in",
  });

  const pkg = sample();
  expect(pkg.packageDigest).toBe(
    "9d5f1660d04d4e42d703fa15d7030b46c5ec0d31e2d0772b522108c21aeaa333",
  );
  const raw = JSON.stringify(pkg);
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw Error(preview.answer);
  const options = {
    store,
    trust,
    font: (key: string) => readFile(join(FONTS, `${key}-latin-wght-normal.woff2`)),
  };
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  const codeDigest = pkg.digests["plugin.mjs"];
  if (!codeDigest) throw Error("Missing workshop program");
  const plugin = workshopProgram(artefactPath(store, codeDigest));
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async () =>
    fakeSupervisor({ plugin }),
  );
  const install = (target: string) =>
    installPrivatePlugin(business, target, owner, raw, preview.preview.consentDigest, options);
  expect(await install(randomUUID())).toEqual({ answer: "private_company_mismatch" });
  const engine = await engineOne(store);
  try {
    expect(await install(company)).toEqual({ answer: "engine_mismatch" });
    expect(engine).toHaveBeenCalledWith(">=0.1.1 <1.0.0");
  } finally {
    engine.mockRestore();
  }
  expect(await install(company)).toEqual({ answer: "installed" });

  const open = () =>
    openPluginScreen(
      business,
      jobs,
      company,
      actor,
      { pluginId, contactId, screen: "guide" },
      options,
    );
  const page = await open();
  if (page.status !== "ok") throw Error(page.status);
  expect(page.packageDigest).toBe(pkg.packageDigest);
  expect(sha256(page.screen.script)).toBe(pkg.digests["screens/guide.js"]);
  expect(sha256(page.screen.style)).toBe(pkg.digests["screens/guide.css"]);
  expect(page.consents).toEqual(["archive"]);
  expect(page.operations).toEqual({
    "workshop.estimate@1": { writes: true },
    "workshop.latest@1": { writes: false },
    "workshop.plan@1": { writes: true },
  });
  const screen = { id: page.screen.id, packageDigest: page.packageDigest };
  const call = (operation: string, input: object, key?: string) =>
    runInteractiveOperation(
      business,
      jobs,
      company,
      actor,
      { pluginId, contactId, screen, operation, input, key, signal: new AbortController().signal },
      options,
    );
  const key = randomUUID();
  const values = { width: 60, pieces: 2 };
  const save = () => call("workshop.estimate@1", values, key);
  const latest = () => call("workshop.latest@1", {});

  // Read through a fresh, ordinary plugin context, independent of the screen and its purpose check.
  const record = async () => {
    const target: PluginContextTarget = {
      companyId: company,
      actor,
      pluginId,
      targetId: contactId,
      operation: "core.plugin.records@1",
    };
    const token = await issuePluginContext(business, target);
    if (!token) throw Error("No context");
    try {
      return await readPluginRecord(business, target, token, "workshop.estimate", "latest", [
        "value",
        "version",
      ]);
    } finally {
      await releasePluginContext(business, target, token);
    }
  };

  expect(await save()).toEqual({ status: "consent_missing" });
  await consent(contactId, "yes");
  const saved = { status: "ok", output: { millimetres: 1200 } };
  expect(await save()).toEqual(saved);
  const expected = {
    status: "ok",
    record: { version: 1, value: { ...values, millimetres: 1200 } },
  };
  expect(await record()).toMatchObject(expected);

  const made = await call("workshop.plan@1", { ...values, lang: "en" }, randomUUID());
  if (made.status !== "ok") throw Error(made.status);
  const document = String(made.output.document);
  const read = () => openPersonalDocument(business, company, actor, contactId, document);
  const print = () => personalDocumentLive(business, company, actor, contactId, document, true);
  const printable = async () => {
    const page = await read();
    if (!page) throw Error("Document missing");
    expect(await print()).toBe(true);
    return documentFile(page, DOCUMENT_TITLE[page.lang]);
  };
  const first = await printable();
  expect(first).toContain("Total: 120 cm");
  expect(sha256(first)).toBe("e5e37af331a82fa93a2e7cd3ee7f00ae4726349c30205ae57429326dc717e20c");

  // Never reinstall or issue a new document here. Replay even when 0188 is still the tip.
  expect(await migrate(migrator, migrations)).toEqual({
    alreadyApplied: 188,
    applied: migrations.slice(188).map((m) => m.name),
  });
  expect(await open()).toEqual(page);
  expect(await save()).toEqual({ status: "already_saved" });
  expect(await latest()).toEqual(saved);
  expect(await record()).toMatchObject(expected);
  expect(await printable()).toBe(first);

  await consent(contactId, "no");
  expect(await latest()).toEqual({ status: "consent_missing" });
  expect(await record()).toEqual({ status: "denied" });
  expect(await read()).toBeUndefined();
  expect(await print()).toBe(false);
}, 60_000);
