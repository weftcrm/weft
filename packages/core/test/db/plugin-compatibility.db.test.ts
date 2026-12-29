// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  BUSINESS_ROLE,
  createContact,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  issuePluginContext,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  openPersonalDocument,
  openPluginScreen,
  type PluginContextTarget,
  type PrivatePluginPackage,
  parsePrivateTrustConfig,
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
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";
import {
  consentFor,
  FONTS,
  fakeSupervisor,
  interactiveTeam,
  workshopProgram,
} from "./interactive-fixture.ts";

const directory = join(import.meta.dirname, "../fixtures/private-0188");
const fixture = (name: string) => readFile(join(directory, name), "utf8");
const raw = await fixture("workshop.json");
const pkg: PrivatePluginPackage = JSON.parse(raw);
const trust = parsePrivateTrustConfig(await fixture("trust.json"));
const company = "2fc3c657-c4f1-4620-ad43-18379f85a935";
const pluginId = "com.example.workshop";
const now = new Date("2026-12-30T00:00:00Z");
const original = {
  person: "bcb98ba9-1f9e-4139-8d58-562dafb1624d",
  contact: "ae4ba261-c3d1-8c17-850c-b721e30b2a6f",
  key: "52b2b0d5-ce64-440a-b0b8-247ad1e5daef",
  document: "96c68820-30fc-4522-b15c-0a5f0ec3d39f",
  print: "e5e37af331a82fa93a2e7cd3ee7f00ae4726349c30205ae57429326dc717e20c",
};

// Restore the rows exactly as saved, without asking the current installer, consent
// writer or renderer to create any of them. Only the embedded font is stored by reference.
async function restore(db: TestDatabase, store: string) {
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  expect((await migrate(migrator, migrations, 188)).applied.at(-1)).toBe("0188_replay_merge_chain");
  const admin = await db.connect("admin");
  const font = await readFile(join(FONTS, "inter-latin-wght-normal.woff2"), "base64");
  const rows = (await fixture("rows.jsonl")).replaceAll("\r\n", "\n");
  expect(sha256(rows)).toBe("e9bc76bdd1d29f275ee777e1cac23eddf658da7b529c0636b8b9d0d5b0c46473");
  await admin.query("begin");
  try {
    // The effects of the 0188 triggers (including grants and consent evidence) are in the dump.
    await admin.query("set local session_replication_role=replica");
    for (const line of rows.trim().split("\n")) {
      const { table, row }: { table: string; row: Record<string, unknown> } = JSON.parse(
        line.replace("@INTER_LATIN_WOFF2@", font),
      );
      if (table === "weft.personal_document_templates")
        expect(row.digest).toBe(`\\x${sha256(String(row.body))}`);
      const name = table
        .split(".")
        .map((part) => admin.escapeIdentifier(part))
        .join(".");
      const columns = Object.keys(row)
        .map((col) => admin.escapeIdentifier(col))
        .join(",");
      await admin.query(
        `insert into ${name} (${columns}) select ${columns} from json_populate_record(null::${name},$1)`,
        [JSON.stringify(row)],
      );
    }
    await admin.query("commit");
  } catch (error) {
    await admin.query("rollback");
    throw error;
  }
  // The artefact names and bytes belong to the old store, too.
  for (const [file, text] of Object.entries(pkg.files)) {
    if (file === "manifest.json") continue;
    const bytes = Buffer.from(text, "base64");
    const digest = sha256(bytes);
    expect(digest).toBe(pkg.digests[file]);
    const extension = file === "plugin.mjs" ? "mjs" : "screen";
    await writeFile(join(store, `${digest}.${extension}`), bytes, { mode: 0o444 });
  }
  await writeFile(
    join(store, `${pkg.digests["plugin.mjs"]}.approval.json`),
    JSON.stringify(pkg.approval),
    { mode: 0o444 },
  );

  expect(await migrate(migrator, migrations)).toEqual({
    alreadyApplied: 188,
    applied: migrations.slice(188).map((m) => m.name),
  });
  const actor: WebActor = {
    kind: "user",
    id: original.person,
    credential: { kind: "web", session: await openFullSession(db, original.person) },
  };
  const business = db.pool(BUSINESS_ROLE);
  return {
    business,
    jobs: db.pool(JOBS_ROLE),
    actor,
    contactId: original.contact,
    consent: consentFor(business, admin, company, actor, pluginId, "archive"),
  };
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

async function installFresh(db: TestDatabase, store: string) {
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

  const preview = inspectPrivatePluginPackage(raw, company, trust, "en", { now });
  if (!preview.ok) throw Error(preview.answer);
  const install = (target: string) =>
    installPrivatePlugin(business, target, owner, raw, preview.preview.consentDigest, {
      store,
      trust,
      now,
    });
  expect(await install(randomUUID())).toEqual({ answer: "private_company_mismatch" });
  const engine = await engineOne(store);
  try {
    expect(await install(company)).toEqual({ answer: "engine_mismatch" });
    expect(engine).toHaveBeenCalledWith(">=0.1.1 <1.0.0");
  } finally {
    engine.mockRestore();
  }
  expect(await install(company)).toEqual({ answer: "installed" });

  return { business, jobs, actor, contactId, consent };
}

it("reopens a signed private plugin, its protected estimate and its document from 0188 after migration", async () => {
  await exercise("0188");
}, 60_000);

it("installs the signed 0188 package only for its company and supported engine on the current schema", async () => {
  await exercise("fresh");
}, 60_000);

async function exercise(source: "0188" | "fresh") {
  const db = await createTestDatabase({ migrate: source === "fresh" });
  onTestFinished(() => db.drop());
  const store = await mkdtemp(join(tmpdir(), "weft-compatibility-"));
  onTestFinished(() => rm(store, { recursive: true, force: true }));
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const options = {
    store,
    trust,
    font: (key: string) => readFile(join(FONTS, `${key}-latin-wght-normal.woff2`)),
  };

  expect(pkg.packageDigest).toBe(
    "9d5f1660d04d4e42d703fa15d7030b46c5ec0d31e2d0772b522108c21aeaa333",
  );
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  const codeDigest = pkg.digests["plugin.mjs"];
  if (!codeDigest) throw Error("Missing workshop program");
  const plugin = workshopProgram(artefactPath(store, codeDigest));
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async () =>
    fakeSupervisor({ plugin }),
  );
  const { business, jobs, actor, contactId, consent } =
    source === "0188" ? await restore(db, store) : await installFresh(db, store);
  const page = await openPluginScreen(
    business,
    jobs,
    company,
    actor,
    { pluginId, contactId, screen: "guide" },
    options,
  );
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
  const key = source === "0188" ? original.key : randomUUID();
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

  const saved = { status: "ok", output: { millimetres: 1200 } };
  let document = original.document;
  if (source === "fresh") {
    expect(await save()).toEqual({ status: "consent_missing" });
    await consent(contactId, "yes");
    expect(await save()).toEqual(saved);
    const made = await call("workshop.plan@1", { ...values, lang: "en" }, randomUUID());
    if (made.status !== "ok") throw Error(made.status);
    document = String(made.output.document);
  }

  expect(await save()).toEqual({ status: "already_saved" });
  expect(await latest()).toEqual(saved);
  expect(await record()).toMatchObject({
    status: "ok",
    record: { version: 1, value: { ...values, millimetres: 1200 } },
  });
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
  if (source === "0188") expect(sha256(first)).toBe(original.print);
  expect(await printable()).toBe(first);
  // A new key must still be able to write to the installed record.
  expect(await call("workshop.estimate@1", { ...values, width: 70 }, randomUUID())).toEqual({
    status: "ok",
    output: { millimetres: 1400, previous: 1200 },
  });
  expect(await latest()).toEqual({ status: "ok", output: { millimetres: 1400 } });

  await consent(contactId, "no");
  expect(await latest()).toEqual({ status: "consent_missing" });
  expect(await record()).toEqual({ status: "denied" });
  expect(await read()).toBeUndefined();
  expect(await print()).toBe(false);
}
