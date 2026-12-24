// SPDX-License-Identifier: AGPL-3.0-only
// What a published installation opens to a private package with code: the interactive operation,
// and nothing else. The settings come from the file that the installer applies to the web app
// and to MCP. Every entry then runs once more with the settings of an installation that already
// runs code everywhere: the same call has to start a job or to return a record there, so a
// refusal in the published installation is the gate and not a mistake of this test.
//
// The people and the company are fictional; addresses use example.test.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  createSite,
  deactivatePerson,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  lineFlows,
  type PersonActor,
  parsePrivateTrustConfig,
  previewPluginDocument,
  RUNTIME_ROLE,
  readRoles,
  recordInstallation,
  runHostedPlugin,
  setPersonRoles,
  setPersonSites,
  venditeAction,
  withCompany,
} from "@weft/core";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import saluti from "@weft/plugin-saluti/manifest.json";
import { hashPassword } from "better-auth/crypto";
import { NextRequest } from "next/server";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import workshop from "../../../../examples/workshop/manifest.json";
import * as files from "../../../../packages/core/src/files.ts";
import {
  type ApprovedRead,
  verifyPrivate,
} from "../../../../packages/core/src/plugin-runner/assistant-write.ts";
import * as gate from "../../../../packages/core/src/plugin-runner/gate.ts";
import * as supervisor from "../../../../packages/core/src/plugin-runner/supervisor.ts";
import { POST as authPost } from "../../app/api/auth/[...all]/route";
import {
  GET as readRecord,
  POST as writeRecord,
} from "../../app/contacts/[id]/plugin-records/route";
import { GET as pluginTabs } from "../../app/contacts/[id]/plugin-tabs/route";
import { createContactAction } from "../../app/contacts/actions";
import { viewer } from "../../app/contacts/read";
import { POST as openModel } from "../../app/files/model/route";
import { POST as pluginAction } from "../../app/plugins/[pluginId]/actions/route";
import { POST as pluginFlow } from "../../app/plugins/[pluginId]/flow/route";
import { POST as interactive } from "../../app/plugins/[pluginId]/interactive/route";
import { GET as screenFrame } from "../../app/plugins/[pluginId]/screens/[screen]/route";
import { readPluginsFor } from "../../app/settings/plugins";
import { POST as importSettings } from "../../app/settings/plugins/import/route";
import { closeBusinessPool, closePluginHostPool, closeRuntimePool } from "../../lib/database";
import { SCREEN_HEADERS as SENT } from "../../lib/plugin-screen/frame";
import { pluginMenuShell } from "../../lib/plugins-menu";
import { fakeRequest, resetFakeRequest } from "../fake-request";

/** Work that a server action leaves for after its answer. */
const later = vi.hoisted(() => [] as (() => Promise<void>)[]);
vi.mock("next/headers", () => import("../fake-request"));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (work: () => Promise<void>) => later.push(work),
}));

const BASE = "http://127.0.0.1:3100";
const PASSWORD = "una password per Giulia";
const PANELS = "com.example.panels";
const SHEETS = workshop.id;
const ROOT = "/var/lib/weft-plugin-launcher";
const company = randomUUID();
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trustText = encodePrivateTrustConfig({
  reviewerActive: reviewer.publicKey,
  publishers: { bottega: [publisher.publicKey] },
});
let db: TestDatabase;
let admin: pg.Client;
let business: pg.Pool;
let jobs: pg.Pool;
let directory: string;
let owner: PersonActor;
let seller: PersonActor;
let site: string;
let contact: string;
let cookie: string;
/** The files that Compose gets for each published installation, in this order. */
const DEPLOYMENTS = {
  "one server": ["test-server/compose.yaml", "test-server/compose.plugins.yaml"],
  // deploy/production/test_server.py proves that its operator gives Compose these three.
  "a dedicated server": [
    "test-server/compose.yaml",
    "production/compose.yaml",
    "test-server/compose.plugins.yaml",
  ],
};
type Settings = { app: Record<string, string>; mcp: Record<string, string> };
const deployed = new Map<string, Settings>();
let published: Settings;
/** The operation of every job that started. */
let started: string[] = [];

/** The variables that one file gives to one service, with the paths of this test. */
async function fileSettings(file: string, service: "app" | "mcp") {
  const text = await readFile(new URL(`../../../../deploy/${file}`, import.meta.url), "utf8");
  const block = text.split(new RegExp(`^  ${service}:$`, "m"))[1]?.split(/^ {2}\w/m)[0] ?? "";
  const names = block.split(/^ {4}environment:$/m)[1]?.split(/^ {4}\w/m)[0] ?? "";
  return Object.fromEntries(
    [...names.matchAll(/^ {6}(\w+): (.+)$/gm)].map(([, name, value]) => [
      name as string,
      (value as string)
        .replace(`${ROOT}/artefacts`, join(directory, "store"))
        .replace(`${ROOT}/trust`, directory),
    ]),
  );
}
async function serviceSettings(files: string[], service: "app" | "mcp") {
  const settings: Record<string, string> = {};
  for (const file of files) Object.assign(settings, await fileSettings(file, service));
  return settings;
}

/** Leaves the web app with these plugin settings alone. */
function use(settings: Record<string, string>) {
  for (const name of [
    "WEFT_PLUGIN_ARTEFACT_STORE",
    "WEFT_PRIVATE_PLUGIN_KEYS",
    "WEFT_INTERACTIVE_PLUGIN_STORE",
    "WEFT_INTERACTIVE_PLUGIN_KEYS",
  ])
    vi.stubEnv(name, settings[name]);
}
const own = () => ({
  WEFT_PLUGIN_ARTEFACT_STORE: join(directory, "store"),
  WEFT_PRIVATE_PLUGIN_KEYS: join(directory, "private-plugin-keys.json"),
});

const words = { note: "Note", value: "Value", save: "Save", run: "Run" };
const text = { type: "string", maxLength: 200 };
const answers = {
  inputSchema: { type: "object", additionalProperties: false, properties: { note: text } },
  outputSchema: { type: "object", additionalProperties: false, properties: { note: text } },
};
const record = (resource: string, op: string, id = `${resource}.${op}`) => ({
  id,
  version: 1,
  risk: op === "read" ? "read" : "internal_write",
  effects: [op === "read" ? "records.read" : "records.write"],
  record: { resource, key: "note", op },
});
/** One package with every entry that a flow does not exclude. */
const panels = {
  ...saluti,
  id: PANELS,
  publisher: "bottega",
  data: {
    ...saluti.data,
    search: [],
    adds: { recordTypes: ["panels.note", "panels.card"] },
    grants: [
      { resource: "core.contact", op: "read", fields: ["contact_id", "name"] },
      ...["panels.note", "panels.card"].flatMap((resource) => [
        { resource, op: "read", fields: ["record_key", "label", "value", "version"] },
        { resource, op: "create", fields: ["record_key", "label", "value"] },
        { resource, op: "update", fields: ["label", "value"] },
      ]),
    ],
  },
  events: {
    emits: [],
    subscribes: [{ id: "core.contact.created", version: 1, fields: ["contact_id"] }],
  },
  actions: [
    {
      id: "panels.price",
      version: 1,
      risk: "read",
      effects: ["records.read"],
      interactive: answers,
    },
    { id: "panels.run", version: 1, risk: "read", effects: [] },
    record("panels.note", "create"),
    ...["read", "create", "update", "undo"].map((op) => record("panels.card", op)),
  ],
  screens: [
    {
      id: "guide",
      title: { en: "Guide", it: "Guida" },
      script: "./screens/guide.js",
      style: "./screens/guide.css",
      operations: ["panels.price@1"],
    },
  ],
  ui: ["contact.detail.tab", "app.menu"].map((slot) => ({
    slot,
    kind: "declarative",
    view: "./views/panels.json",
    content: {
      title: { en: "Panels", it: "Pannelli" },
      messages: { en: words, it: words },
      blocks: [
        { component: "field", input: "text", name: "label", label: "note", required: true },
        { component: "field", input: "text", name: "value", label: "value", required: true },
        { component: "button", label: "save", submit: true, action: "panels.note.create@1" },
        { component: "button", label: "run", action: "panels.run@1" },
        ...(slot === "app.menu"
          ? []
          : [
              {
                component: "model",
                label: "note",
                description: "note",
                empty: "note",
                format: "stl",
              },
            ]),
      ],
    },
  })),
};
/** One package with a flow on the contact and on a line of a quote, and with documents. */
const sheets = {
  ...workshop,
  // A package without code binds its flow to its fields. This one computes with its code.
  ui: workshop.ui.map((view) => {
    const { binding: _, ...flow } = view.content.flow;
    return { ...view, content: { ...view.content, flow } };
  }),
  actions: [
    ...workshop.actions,
    ...["workshop.supplier", "workshop.order"].map((id) => ({
      id,
      version: 1,
      risk: "read",
      effects: [],
    })),
  ],
  documents: {
    supplierDocument: "workshop.supplier@1",
    orderDocument: "workshop.order@1",
    purchaseFields: ["finish"],
    supplierRows: ["Oak"],
  },
};

function pack(manifest: object, code: string | null = "export {};\n") {
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: {
        "manifest.json": JSON.stringify(manifest),
        ...(code !== null && { "plugin.mjs": code }),
        ...("screens" in manifest && {
          "screens/guide.js": "weft.opened;",
          "screens/guide.css": "body { margin: 0 }",
        }),
      },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(
    raw,
    company,
    parsePrivateTrustConfig(trustText),
    "en",
  );
  if (!preview.ok) throw new Error(JSON.stringify(preview));
  return [raw, preview.preview.consentDigest] as const;
}
const install = (manifest: object, code?: string | null) =>
  installPrivatePlugin(business, company, owner, ...pack(manifest, code));

/** A request of the browser of the seller. */
function ask(path: string, body?: object) {
  resetFakeRequest();
  fakeRequest.headers.set("cookie", cookie);
  return new Request(`${BASE}${path}`, {
    ...(body && { method: "POST", body: JSON.stringify(body) }),
    headers: { origin: BASE, "content-type": "application/json", cookie },
  });
}
const params = <T extends object>(value: T) => ({ params: Promise.resolve(value) });
/** The cookie of a new session of this person. */
async function signIn(email: string) {
  const signedIn = await authPost(
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
  );
  return signedIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0] as string)
    .find((value) => /^weft\.session_token=./.test(value)) as string;
}
const said = async (response: Response) => [response.status, (await response.json()).status];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "weft-published-"));
  await writeFile(join(directory, "private-plugin-keys.json"), trustText);
  await mkdir(join(directory, "store"));
  for (const [name, files] of Object.entries(DEPLOYMENTS))
    deployed.set(name, {
      app: await serviceSettings(files, "app"),
      mcp: await serviceSettings(files, "mcp"),
    });
  published = deployed.get("one server") as Settings;
  db = await createTestDatabase();
  admin = await db.connect("admin");
  await closeRuntimePool();
  await closeBusinessPool();
  await closePluginHostPool();
  for (const [name, value] of Object.entries({
    WEFT_DATABASE_URL: db.urlFor(RUNTIME_ROLE),
    WEFT_BUSINESS_DATABASE_URL: db.urlFor(BUSINESS_ROLE),
    WEFT_JOBS_DATABASE_URL: db.urlFor(JOBS_ROLE),
    WEFT_AUTH_SECRET: randomBytes(32).toString("hex"),
    WEFT_BASE_URL: BASE,
    WEFT_COMPANY_ID: company,
  }))
    vi.stubEnv(name, value);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  const runtime = db.pool(RUNTIME_ROLE);
  const hash = () => hashPassword(PASSWORD);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  await recordInstallation(runtime, company);
  const actor = async (id: string): Promise<PersonActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  });
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const giulia = { name: "Giulia", email: "giulia@example.test" };
  const person = await createPerson(business, company, owner, giulia, hash);
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  await setPersonRoles(business, company, owner, person, [role?.id as string]);
  site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, person, [site]);
  await setPersonSites(business, company, owner, owner.id, [site]);
  cookie = await signIn(giulia.email);
  ask("/");
  seller = (await viewer()) as PersonActor;
  contact = await createContact(business, company, seller, {
    kind: "person",
    name: "Anna",
    siteId: site,
    source: "walk_in",
  });

  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  vi.spyOn(files, "listContactPrivateAssets").mockResolvedValue([
    { id: contact, displayName: "part.stl", mediaType: "model/stl", byteSize: 1 },
  ] as never);
  vi.spyOn(files, "openPrivateModelAsset").mockResolvedValue({
    displayName: "part.stl",
    byteSize: 1,
    model: {},
  } as never);
  // The host side of a supervisor, which only says that a job started.
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async (config) => ({
    async run(work) {
      const signal = work.signal ?? new AbortController().signal;
      if (!(await work.current(signal))) return "context_denied";
      let operation = "";
      await work.start((input) => {
        operation = String((input as { operation?: unknown }).operation ?? "event or contact");
      }, signal);
      started.push(`${operation} at ${config.socketPath ?? "its own launcher"}`);
      work.result?.(
        operation === "rates.check@1"
          ? { new: [{ field: "oak", line: 1 }], changed: [], refused: [] }
          : { note: "done" },
      );
      return "complete";
    },
    async close() {},
  }));
  use(published.app);
  for (const manifest of [panels, sheets])
    expect(await install(manifest)).toEqual({ answer: "installed" });
  use(own());
  for (const id of ["com.weft.tax-it", "com.weft.vendite"])
    expect(await installOfficialPlugin(business, company, owner, id)).toEqual({
      answer: "installed",
    });
}, 60_000);
afterEach(() => {
  started = [];
  later.length = 0;
});
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await closePluginHostPool();
  await closeRuntimePool();
  await closeBusinessPool();
  await db?.drop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const generation = async (plugin: string) =>
  (
    await admin.query<{ g: string }>(
      "select context_revision::text g from weft.plugins where plugin_id=$1",
      [plugin],
    )
  ).rows[0]?.g as string;

/** Rows that a job, a queued event or a write of a plugin would leave. */
const traces = async () =>
  (
    await admin.query(
      `select (select count(*)::int from weft.plugin_data) records,
              (select count(*)::int from weft.plugin_sheets) sheets,
              (select count(*)::int from weft.plugin_contexts) contexts,
              (select count(*)::int from weft.plugin_event_contexts) events,
              (select count(*)::int from weft.plugin_jobs) jobs`,
    )
  ).rows[0];

/** Every entry of the application that a plugin with code had before the interactive one. */
const entries: Record<string, () => Promise<unknown>> = {
  "contact tab": async () => {
    const response = await pluginTabs(
      ask(`/contacts/${contact}/plugin-tabs`),
      params({ id: contact }),
    );
    const tabs = (await response.json()) as { pluginId: string; content: { blocks: object[] } }[];
    // A tab with no block has only the link of a screen, which runs no code.
    return [PANELS, SHEETS].flatMap((id) =>
      tabs
        .filter((tab) => tab.pluginId === id)
        .map(({ content }) => (content.blocks.length ? id : `links of ${id}`)),
    );
  },
  menu: async () => {
    ask("/");
    return (await pluginMenuShell("en")).map(({ href }) => href);
  },
  "record action": async () =>
    said(
      await pluginAction(
        ask(`/plugins/${PANELS}/actions`, {
          slot: "contact.detail.tab",
          contactId: contact,
          action: "panels.note.create@1",
          values: { label: "Width", value: "42" },
        }),
        params({ pluginId: PANELS }),
      ),
    ),
  "action from a contact": async () =>
    said(
      await pluginAction(
        ask(`/plugins/${PANELS}/actions`, {
          slot: "contact.detail.tab",
          contactId: contact,
          action: "panels.run@1",
          values: {},
        }),
        params({ pluginId: PANELS }),
      ),
    ),
  "action from the menu": async () =>
    said(
      await pluginAction(
        ask(`/plugins/${PANELS}/actions`, { slot: "app.menu", action: "panels.run@1", values: {} }),
        params({ pluginId: PANELS }),
      ),
    ),
  "plugin record, written": async () =>
    said(
      await writeRecord(
        ask(`/contacts/${contact}/plugin-records`, {
          pluginId: PANELS,
          resource: "panels.card",
          recordKey: "note",
          op: "create",
          label: "Height",
          value: "24",
        }),
        params({ id: contact }),
      ),
    ),
  "plugin record, read": async () =>
    said(
      await readRecord(
        ask(`/contacts/${contact}/plugin-records?plugin=${PANELS}&resource=panels.card&key=note`),
        params({ id: contact }),
      ),
    ),
  "model of a file": async () =>
    (
      await openModel(
        new NextRequest(
          ask("/files/model", {
            assetId: contact,
            format: "stl",
            pluginId: PANELS,
            contactId: contact,
          }),
        ),
      )
    ).status,
  "flow of a contact": async () => {
    const send = async (more: object) => {
      const body = {
        target: { slot: "contact.detail.tab", contact },
        generation: await generation(SHEETS),
        ...more,
      };
      const request = ask(`/plugins/${SHEETS}/flow`, body);
      return (await pluginFlow(request, params({ pluginId: SHEETS }))).json();
    };
    const opened = await send({ phase: "open" });
    if (opened.status !== "ok") return opened.status;
    const { mode, stamp } = opened;
    const values = { width: 42, finish: "oak", code: "A" };
    // The answer of the double is no result of a flow: the job started, and the host refuses it.
    return (await send({ phase: "calculate", mode, stamp, values, decisions: {} })).status;
  },
  "flow of a quote line": async () =>
    (await lineFlows(business, jobs, company, seller)).map(({ pluginId }) => pluginId),
  document: async () => {
    const source = {
      plugin: SHEETS,
      generation: await generation(SHEETS),
      sheets: [{ binding: {}, payload: {}, excluded: [] }],
      suppliers: ["Joinery"],
      seconds: 60,
    };
    // The sheet of a sold quote, which has its own tests.
    const pool = new Proxy(business, {
      get(target, name) {
        if (name !== "connect") return Reflect.get(target, name, target);
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, key) {
              const value = Reflect.get(inner, key, inner);
              if (key !== "query") return typeof value === "function" ? value.bind(inner) : value;
              return (sql: string, values?: unknown[]) =>
                sql.includes("weft.plugin_document(")
                  ? Promise.resolve({ rows: [{ result: source }] })
                  : inner.query(sql, values);
            },
          });
        };
      },
    });
    const line = { line: randomUUID(), supplier: "Joinery" };
    return previewPluginDocument(
      { pool, companyId: company, actor: seller },
      jobs,
      randomUUID(),
      "en",
      line,
    ).then(
      () => "drawn",
      (error: Error) => error.message,
    );
  },
  "new contact, as an event": async () => {
    ask("/contacts/new");
    const form = new FormData();
    for (const [name, value] of Object.entries({
      kind: "person",
      name: "Bruno",
      source: "walk_in",
      site,
    }))
      form.append(name, value);
    // The redirect to the new contact is how the action ends.
    await createContactAction(form).catch(() => undefined);
    const queued = later.length;
    for (const work of later) await work();
    return queued;
  },
  "event of a contact": async () => {
    const fact = await admin.query<{ id: string }>(
      "select id::text from weft.audit_facts where company_id=$1 and action_id='core.contact.created' order by occurred_at desc limit 1",
      [company],
    );
    return runHostedPlugin(business, jobs, {
      companyId: company,
      fact: fact.rows[0]?.id as string,
    });
  },
  "Sales action": () => venditeAction(business, jobs, company, owner, "sales.products.list@1"),
};

/** A read of an assistant, up to the point where its code would start. */
async function assistant() {
  const row = await withCompany(jobs, company, async (client) => {
    const live = await client.query("select * from weft.plugin_private_live($1,$2)", [
      PANELS,
      "bottega",
    ]);
    return { ...live.rows[0], installation: randomUUID(), action: "panels.run" } as ApprovedRead;
  });
  const store = process.env.WEFT_PLUGIN_ARTEFACT_STORE ?? "";
  return verifyPrivate(row, company, store, process.cwd()).then(
    () => "verified",
    (error: { code?: string }) => error.code,
  );
}

/** The signed reviews in the store, which let the launcher run a bundle. */
const reviews = async () =>
  (await readdir(join(directory, "store")))
    .filter((name) => name.endsWith(".approval.json"))
    .map((name) => join(directory, "store", name));

const price = () =>
  interactive(
    ask(`/plugins/${PANELS}/interactive`, {
      contactId: contact,
      operation: "panels.price@1",
      input: { note: "Oak" },
    }),
    params({ pluginId: PANELS }),
  );

/** What the frame of the screen gets. It runs in the browser, never in the runner. */
const screen = async ({
  plugin = PANELS,
  id = "guide",
  digest = "",
  as = cookie,
  headers = {},
} = {}) => {
  const { rows } = await admin.query<{ digest: string }>(
    `select k.package_digest as digest from weft.private_plugin_packages k
     join weft.plugins p on p.company_id=k.company_id and p.id=k.plugin where p.plugin_id=$1`,
    [PANELS],
  );
  const request = ask(`/plugins/${plugin}/screens/${id}?package=${digest || rows[0]?.digest}`);
  const all = {
    cookie: as,
    "sec-fetch-dest": "iframe",
    "sec-fetch-site": "same-origin",
    ...headers,
  };
  for (const [name, value] of Object.entries(all)) request.headers.set(name, value);
  const response = await screenFrame(request, params({ pluginId: plugin, screen: id }));
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  };
};
const SCREEN_HEADERS = Object.fromEntries(new Headers(SENT));
/** The one answer of every refusal. */
const NO_SCREEN = { status: 404, headers: SCREEN_HEADERS, body: "" };
const shown = async (request?: Parameters<typeof screen>[0]) => {
  const { status, body } = await screen(request);
  return status === 200 && body.includes("weft.opened;");
};

it("reads the settings that each published installation gives to the web app and to MCP", () => {
  const store = join(directory, "store");
  for (const name of Object.keys(DEPLOYMENTS)) {
    const { app, mcp } = deployed.get(name) as Settings;
    // The database of each service proves that the files were read, and not only the last one.
    expect(Object.keys(app), name).toContain("WEFT_BUSINESS_DATABASE_URL");
    expect(Object.keys(mcp), name).toContain("WEFT_ASSISTANT_DATABASE_URL");
    const plugins = (settings: Record<string, string>) =>
      Object.fromEntries(Object.entries(settings).filter(([key]) => key.includes("PLUGIN")));
    expect(plugins(app), name).toEqual({
      WEFT_INTERACTIVE_PLUGIN_STORE: store,
      WEFT_INTERACTIVE_PLUGIN_KEYS: join(directory, "private-plugin-keys.json"),
    });
    expect(plugins(mcp), name).toEqual({ WEFT_PLUGIN_ARTEFACT_STORE: store });
  }
});

it.each(Object.keys(DEPLOYMENTS))(
  "opens only the interactive operation to a package with code in a published installation: %s",
  async (name) => {
    const published = deployed.get(name) as Settings;
    use(published.app);
    const before = await traces();
    const answers: Record<string, unknown> = {};
    for (const [name, enter] of Object.entries(entries)) answers[name] = await enter();
    expect(answers).toEqual({
      "contact tab": [`links of ${PANELS}`, `links of ${SHEETS}`],
      menu: [],
      "record action": [409, "plugin_disabled"],
      "action from a contact": [409, "plugin_disabled"],
      "action from the menu": [409, "plugin_disabled"],
      "plugin record, written": [403, "denied"],
      "plugin record, read": [403, "denied"],
      "model of a file": 404,
      "flow of a contact": "plugin_invalid",
      "flow of a quote line": [],
      document: "unavailable",
      // The action does not even read the event of the new contact.
      "new contact, as an event": 0,
      "event of a contact": "unavailable",
      "Sales action": "invalid",
    });
    expect(started).toEqual([]);
    expect(await traces()).toEqual(before);

    // Not even the review that the launcher asks for: MCP leaves the store as it is.
    await Promise.all((await reviews()).map((path) => rm(path)));
    use(published.mcp);
    expect(await assistant()).toBe("context_denied");
    expect(await reviews()).toEqual([]);

    use(published.app);
    const response = await price();
    expect(await response.json()).toEqual({ status: "ok", output: { note: "done" } });
    expect(started).toEqual([
      "panels.price@1 at /var/lib/weft-plugin-launcher/channel/launcher.sock",
    ]);
    expect(await shown()).toBe(true);
    use({});
    expect(await screen()).toEqual(NO_SCREEN);
  },
);

it("gives a screen only to a person who may start its operations, and one answer to all others", async () => {
  use(published.app);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const answers: Record<string, unknown> = {};
  const refused = async (name: string, request?: Parameters<typeof screen>[0]) => {
    answers[name] = await screen(request);
  };
  const ada = { name: "Ada", email: "ada@example.test" };
  const id = await createPerson(business, company, owner, ada, () => hashPassword(PASSWORD));
  const as = await signIn(ada.email);
  const roles = await readRoles(business, company, owner);
  const role = (key: string) => [roles.find((r) => r.readyKey === key)?.id as string];
  const sites = (await admin.query("select id from weft.sites")).rows.map(({ id: site }) => site);
  const stored = join(directory, "store");
  const script = (await readdir(stored)).filter((name) => name.endsWith(".screen"));
  const text = await Promise.all(script.map((name) => readFile(join(stored, name))));
  const change = async (to: "enable" | "disable") =>
    expect(await changePlugin(business, company, owner, to, PANELS)).toEqual({
      answer: `${to}d`,
    });
  const phase = (word: string | null) =>
    admin.query(`comment on schema weft_meta is ${word ? `'${word}'` : "null"}`);
  try {
    await refused("a person without a role", { as });
    await refused("a person without a role, for an absent plugin", { as, plugin: "com.x.absent" });
    await setPersonRoles(business, company, owner, id, role("sales"));
    await refused("a person without a branch", { as });
    await setPersonSites(business, company, owner, id, sites);
    expect(await shown({ as })).toBe(true);

    await refused("an absent plugin", { plugin: "com.x.absent" });
    await refused("a name that is no plugin", { plugin: "../x" });
    await refused("another package", { digest: "0".repeat(64) });
    await refused("no such screen", { id: "other" });
    await refused("nobody", { as: "" });
    await refused("a tab", { headers: { "sec-fetch-dest": "document" } });
    await refused("another site", { headers: { "sec-fetch-site": "cross-site" } });
    await change("disable");
    await refused("a plugin that is off");
    await change("enable");
    for (const word of ["review", "unknown-example"]) {
      await phase(word);
      await refused(`a copy in the phase ${word}`);
    }
    await phase(null);
    expect(await shown()).toBe(true);
    expect((await readPluginsFor(owner))?.screenless).toEqual([]);

    log.mockClear();
    await setPersonRoles(business, company, owner, id, []);
    for (const name of script) await rm(join(stored, name), { force: true });
    await refused("files gone, without a role", { as });
    // Nothing was read about the plugin: a person without the right cannot measure it either.
    expect(log).not.toHaveBeenCalled();
    await refused("files gone");
    expect(log).toHaveBeenCalled();
    // The reason is for the owner alone.
    // Both plugins here have the same two files.
    expect((await readPluginsFor(owner))?.screenless.toSorted()).toEqual(
      [PANELS, SHEETS].toSorted(),
    );
    for (const [index, name] of script.entries())
      await writeFile(join(stored, name), text[index] as Buffer, { mode: 0o444 });
    expect(await shown()).toBe(true);
    expect((await readPluginsFor(owner))?.screenless).toEqual([]);

    await setPersonRoles(business, company, owner, id, role("sales"));
    expect(await shown({ as })).toBe(true);
    await deactivatePerson(business, company, owner, id);
    await refused("a person who was suspended", { as });
  } finally {
    await phase(null);
    log.mockRestore();
  }
  for (const [name, answer] of Object.entries(answers)) expect(answer, name).toEqual(NO_SCREEN);
});

it("says in the log why an interactive operation is unavailable, for every setting", async () => {
  const other = join(directory, "other");
  await mkdir(other);
  await writeFile(join(other, "keys.json"), "{}");
  const store = "WEFT_INTERACTIVE_PLUGIN_STORE";
  const keys = "WEFT_INTERACTIVE_PLUGIN_KEYS";
  const [ownStore, ownKeys] = ["WEFT_PLUGIN_ARTEFACT_STORE", "WEFT_PRIVATE_PLUGIN_KEYS"];
  const integrity = "weft plugin integrity: verification unavailable";
  const noStore = [503, "unavailable", `${integrity} private_artefact_store ${store}`];
  const badStore = [409, "plugin_invalid", `${integrity} private_artefact_store`];
  const noKeys = [409, "plugin_invalid", `${integrity} private_trust`];
  const setting = (name: string) => [
    503,
    "unavailable",
    `weft: plugins.unavailable setting=${name}`,
  ];
  const failed = (error: string) => [503, "unavailable", `weft: plugins.unavailable name=${error}`];
  const signIn = failed("AuthConfigError");
  const cases: [string, Record<string, string | undefined>, unknown[]][] = [
    ["store missing", { [store]: undefined }, noStore],
    ["store empty", { [store]: "" }, noStore],
    ["store not there", { [store]: join(directory, "absent") }, badStore],
    ["store relative", { [store]: "store" }, badStore],
    ["store is a file", { [store]: join(other, "keys.json") }, badStore],
    ["keys missing", { [keys]: undefined }, noKeys],
    ["keys empty", { [keys]: "" }, noKeys],
    ["keys not there", { [keys]: join(directory, "absent") }, noKeys],
    ["keys malformed", { [keys]: join(other, "keys.json") }, noKeys],
    ["both missing", { [store]: undefined, [keys]: undefined }, noStore],
    ["ordinary store alone", { ...own(), [ownKeys]: undefined }, noKeys],
    ["ordinary keys alone", { ...own(), [ownStore]: undefined, [store]: undefined }, noStore],
    ...["WEFT_BUSINESS_DATABASE_URL", "WEFT_JOBS_DATABASE_URL"].flatMap((name): typeof cases => [
      [`${name} missing`, { [name]: undefined }, setting(name)],
      [`${name} empty`, { [name]: "" }, setting(name)],
    ]),
    [
      "both databases missing",
      { WEFT_BUSINESS_DATABASE_URL: undefined, WEFT_JOBS_DATABASE_URL: undefined },
      setting("WEFT_BUSINESS_DATABASE_URL,WEFT_JOBS_DATABASE_URL"),
    ],
    ...["WEFT_BUSINESS_DATABASE_URL", "WEFT_JOBS_DATABASE_URL"].flatMap((name): typeof cases => [
      [
        `${name} malformed`,
        { [name]: "postgres://secret-value:port/x" },
        failed("TypeError code=other"),
      ],
      [
        `${name} of another role`,
        { [name]: db.urlFor(RUNTIME_ROLE) },
        failed("UnsafeConnectionError"),
      ],
      [
        `${name} without a server`,
        { [name]: "postgres://secret-value@127.0.0.1:1/x" },
        failed("Error code=ECONNREFUSED"),
      ],
    ]),
    // The sign-in needs these before the operation does.
    ["company not a uuid", { WEFT_COMPANY_ID: "bottega" }, signIn],
    ...["WEFT_COMPANY_ID", "WEFT_DATABASE_URL", "WEFT_AUTH_SECRET", "WEFT_BASE_URL"].flatMap(
      (name): typeof cases => [
        [`${name} missing`, { [name]: undefined }, signIn],
        [`${name} empty`, { [name]: "" }, signIn],
      ],
    ),
  ];
  const good = { ...process.env };
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const answers: unknown[] = [];
  try {
    for (const [name, wrong] of cases) {
      use(published.app);
      for (const [key, value] of Object.entries(wrong)) vi.stubEnv(key, value);
      // A pool that is open would hide a wrong address.
      await Promise.all([closeBusinessPool(), closePluginHostPool()]);
      log.mockClear();
      const response = await price();
      const body = await response.json();
      expect(Object.keys(body), name).toEqual(["status"]);
      // The whole line, so a value of a setting cannot hide in it.
      answers.push([name, response.status, body.status, ...log.mock.calls.map((l) => l.join(" "))]);
      for (const key of Object.keys(wrong)) vi.stubEnv(key, good[key]);
    }
  } finally {
    log.mockRestore();
    use(published.app);
    await Promise.all([closeBusinessPool(), closePluginHostPool()]);
  }
  expect(answers).toEqual(cases.map(([name, , expected]) => [name, ...expected]));
  expect(started).toEqual([]);
  // The settings were the only reason.
  expect((await price()).status).toBe(200);
});

it("changes nothing where an installation already runs code on every entry", async () => {
  use(own());
  const answers: Record<string, unknown> = {};
  const jobsOf: Record<string, string[]> = {};
  for (const [name, enter] of Object.entries(entries)) {
    started = [];
    answers[name] = await enter();
    jobsOf[name] = started;
  }
  expect(answers).toEqual({
    "contact tab": [PANELS, SHEETS],
    menu: [`/plugins/${PANELS}`, `/plugins/${SHEETS}`],
    "record action": [200, "accepted"],
    "action from a contact": [200, "accepted"],
    "action from the menu": [200, "accepted"],
    "plugin record, written": [200, "saved"],
    "plugin record, read": [200, "ok"],
    "model of a file": 200,
    "flow of a contact": "invalid_output",
    "flow of a quote line": [SHEETS],
    document: "invalid document",
    "new contact, as an event": 1,
    "event of a contact": "complete",
    // The double asks for no list, so only the started job tells this answer from a refusal.
    "Sales action": "invalid",
  });
  const job = (operation: string) => [`${operation}@1 at its own launcher`];
  expect(jobsOf).toEqual({
    "contact tab": job("core.contact.read"),
    menu: [],
    "record action": [],
    "action from a contact": job("panels.run"),
    "action from the menu": job("panels.run"),
    "plugin record, written": [],
    "plugin record, read": [],
    "model of a file": [],
    "flow of a contact": job("workshop.measure"),
    "flow of a quote line": [],
    document: job("workshop.supplier"),
    "new contact, as an event": job("core.contact.created"),
    "event of a contact": job("core.contact.created"),
    "Sales action": job("sales.products.list"),
  });
  expect(await assistant()).toBe("verified");
  started = [];
  expect((await price()).status).toBe(200);
  expect(started).toEqual(["panels.price@1 at its own launcher"]);

  // The interactive operation has no second way in: the older action entry does not run it.
  started = [];
  const { rows } = await admin.query<{ digest: string }>(
    `select k.package_digest as digest from weft.private_plugin_packages k
     join weft.plugins p on p.company_id=k.company_id and p.id=k.plugin where p.plugin_id=$1`,
    [PANELS],
  );
  const declared = (operation: string) =>
    runHostedPlugin(business, jobs, {
      companyId: company,
      pluginId: PANELS,
      actor: seller,
      operation,
      packageDigest: rows[0]?.digest as string,
      values: {},
    });
  expect(await declared("panels.price@1")).toBe("context_denied");
  expect(started).toEqual([]);
  expect(await declared("panels.run@1")).toBe("complete");
});

it("installs in a published installation only a package with code that has an interactive operation", async () => {
  use(published.app);
  const plain = {
    ...saluti,
    id: "com.example.plain",
    publisher: "bottega",
  };
  for (const code of ["export {};\n", null])
    expect(await install(plain, code)).toEqual({ answer: "private_trust_unavailable" });
  // What another configuration installed stays closed: it cannot be enabled again here.
  use(own());
  expect(await install(plain)).toEqual({ answer: "installed" });
  await changePlugin(business, company, owner, "disable", plain.id);
  use(published.app);
  expect(await changePlugin(business, company, owner, "enable", plain.id)).toEqual({
    answer: "integrity_unavailable",
  });
  expect(await changePlugin(business, company, owner, "disable", PANELS)).toMatchObject({
    answer: "disabled",
  });
  expect(await changePlugin(business, company, owner, "enable", PANELS)).toMatchObject({
    answer: "enabled",
  });
});

it("imports a settings file for the owner with the second factor, and for nobody else", async () => {
  use(published.app);
  const RATES = "com.example.rates";
  const manifest = {
    ...saluti,
    id: RATES,
    publisher: "bottega",
    events: { emits: [], subscribes: [] },
    ui: [],
    data: {
      ...saluti.data,
      search: [],
      adds: { companyRecordTypes: ["rates.table"] },
      companySchemas: { "rates.table": { scope: "company", access: "owner" } },
      grants: [
        { resource: "rates.table", op: "read", fields: ["value", "version"] },
        { resource: "rates.table", op: "create", fields: ["record_key", "label", "value"] },
        { resource: "rates.table", op: "update", fields: ["value"] },
      ],
    },
    actions: [{ id: "rates.check", version: 1, risk: "read", effects: [] }],
    imports: [
      {
        id: "rates",
        title: { en: "Rates", it: "Tariffe" },
        resource: "rates.table",
        key: "current",
        maxBytes: 1024,
        check: "rates.check@1",
        fields: { oak: { en: "Oak", it: "Rovere" } },
        refusals: {},
      },
    ],
  };
  expect(await install(manifest)).toEqual({ answer: "installed" });
  const file = '{"version": 1, "oak": 918273.5}';
  const send = async (as: string, digest?: string, plugin = RATES) => {
    const form = new FormData();
    form.set("plugin", plugin);
    form.set("kind", "rates");
    form.set("file", new File([file], "secret-name.json"));
    if (digest !== undefined) form.set("digest", digest);
    resetFakeRequest();
    fakeRequest.headers.set("cookie", as);
    const response = await importSettings(
      new NextRequest(`${BASE}/settings/plugins/import`, {
        method: "POST",
        headers: { origin: BASE, cookie: as },
        body: form,
      }),
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.text();
    expect(body).not.toMatch(/918273|secret-name/);
    return [response.status, body && JSON.parse(body)];
  };
  const marco = await signIn("marco@example.test");
  const factor = async (at: string) => {
    await admin.query("set session_replication_role=replica");
    const { rowCount } = await admin.query(
      `update weft_auth.sessions set second_factor_at=${at} where user_id=$1`,
      [owner.id],
    );
    await admin.query("set session_replication_role=origin");
    expect(rowCount).toBeGreaterThan(0);
  };
  await factor("null");
  // One answer, whether the plugin exists or not: a seller, and an owner without the second factor.
  for (const as of [cookie, marco])
    for (const plugin of [RATES, "com.example.none"])
      expect(await send(as, undefined, plugin)).toEqual([403, ""]);
  expect(started).toEqual([]);
  expect((await readPluginsFor(seller))?.imports.size ?? 0).toBe(0);

  await factor("now()");
  const [status, exam] = await send(marco);
  expect([status, exam]).toEqual([
    200,
    {
      status: "examined",
      version: 1,
      digest: expect.any(String),
      findings: { new: [{ field: "oak", line: 1 }], changed: [], refused: [] },
    },
  ]);
  // The published store belongs to the persistent launcher.
  expect(started).toEqual([`rates.check@1 at ${ROOT}/channel/launcher.sock`]);
  expect(await send(marco, exam.digest)).toEqual([200, { status: "imported", version: 1 }]);
  expect(await send(marco, exam.digest)).toEqual([200, { status: "already_imported", version: 1 }]);
  const page = await readPluginsFor(owner);
  expect([...(page?.imports ?? [])]).toEqual([
    [RATES, [{ kind: "rates", version: 1, person: "Marco", importedAt: expect.any(Date) }]],
  ]);
});
