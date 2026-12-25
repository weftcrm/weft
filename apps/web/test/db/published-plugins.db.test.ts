// SPDX-License-Identifier: AGPL-3.0-only
// What a private package with code runs in a published installation: every entry of the web app,
// and nothing when the barrier, the bundle, the plugin, the runner or a review does not allow it.
// The settings come from the file that the installer applies to the web app and to MCP. The same
// entries also run with the settings of an installation of its own, so an answer here is of the
// installation and not a mistake of this test.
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
import { RunnerError } from "../../../../packages/core/src/plugin-runner/errors.ts";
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
import { GET as scenePage } from "../../app/plugins/[pluginId]/screens/[screen]/scene/route";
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
const OWN = "its own launcher";
/** The operation of every job that started, its launcher and who waits for it in the queue. */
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
      scene: {
        type: "object",
        additionalProperties: false,
        properties: { pieces: { type: "integer", minimum: 1, maximum: 9 } },
      },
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
      const place = config.queue ? `, for a ${config.queue.kind}` : "";
      started.push(`${operation} at ${config.socketPath ?? OWN}${place}`);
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

/** Every entry of the application that a plugin with code had before the interactive one. */
const entries: Record<string, () => Promise<unknown>> = {
  "contact tab": async () => {
    const response = await pluginTabs(
      ask(`/contacts/${contact}/plugin-tabs`),
      params({ id: contact }),
    );
    const tabs = (await response.json()) as { pluginId: string; content: { blocks: object[] } }[];
    // A tab with no block has only the links of its screens, which run no job.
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
    }).catch((error: { code?: string }) => error.code);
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

/** The digest of the package that is installed now. */
const present = async () => {
  const { rows } = await admin.query<{ digest: string }>(
    `select k.package_digest as digest from weft.private_plugin_packages k
     join weft.plugins p on p.company_id=k.company_id and p.id=k.plugin where p.plugin_id=$1`,
    [PANELS],
  );
  return rows[0]?.digest;
};
/** The second window of the screen, without the numbers that change at each answer. */
const sceneWindow = async ({ plugin = PANELS, id = "guide", digest = "", as = cookie } = {}) => {
  const address = `/plugins/${plugin}/screens/${id}/scene?package=${digest || (await present())}`;
  const request = ask(address);
  request.headers.set("cookie", as);
  const response = await scenePage(request, params({ pluginId: plugin, screen: id }));
  const clean = (text: string) => text.replaceAll(/nonce[=-]"?[\w+/=]+"?/g, "nonce");
  return {
    status: response.status,
    policy: clean(response.headers.get("content-security-policy") ?? ""),
    body: clean(await response.text()),
  };
};
/** What the frame of the screen gets. It runs in the browser, never in the runner. */
const screen = async ({
  plugin = PANELS,
  id = "guide",
  digest = "",
  as = cookie,
  headers = {},
} = {}) => {
  const request = ask(`/plugins/${plugin}/screens/${id}?package=${digest || (await present())}`);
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

const LAUNCHER = "/var/lib/weft-plugin-launcher/channel/launcher.sock";
/** What each entry answers when the code of the plugin runs. */
const OPEN = {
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
};
/** What each entry answers when Weft does not trust the code, or may not run it. */
const SHUT = {
  "contact tab": [],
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
  // The contact is saved, and its event starts nothing.
  "new contact, as an event": 1,
  "event of a contact": "failed",
  "Sales action": "invalid",
};
/** The jobs that each entry starts, at this launcher. Only the published one has a queue. */
const jobsAt = (launcher: string) => {
  const job = (operation: string, kind = "person") => [
    `${operation}@1 at ${launcher}${launcher === OWN ? "" : `, for a ${kind}`}`,
  ];
  return {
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
    "new contact, as an event": job("core.contact.created", "background"),
    "event of a contact": job("core.contact.created", "background"),
  };
};
/** Goes through every entry. `before` runs in front of each one. */
async function enterAll(before: () => Promise<unknown> = async () => {}) {
  // An earlier pass has written the same records.
  await admin.query("delete from weft.plugin_data");
  const answers: Record<string, unknown> = {};
  const jobsOf: Record<string, string[]> = {};
  for (const [name, enter] of Object.entries(entries)) {
    await before();
    started = [];
    later.length = 0;
    answers[name] = await enter();
    jobsOf[name] = started;
  }
  return { answers, jobsOf };
}

it.each(Object.keys(DEPLOYMENTS))(
  "opens every entry of the web app to a package with code in a published installation: %s",
  async (name) => {
    const published = deployed.get(name) as Settings;
    use(published.app);
    const { answers, jobsOf } = await enterAll();
    expect(answers).toEqual(OPEN);
    // The code of the official Sales plugin is another road, which stays closed.
    expect(jobsOf).toEqual({ ...jobsAt(LAUNCHER), "Sales action": [] });

    // Not even the review that the launcher asks for: MCP leaves the store as it is.
    await Promise.all((await reviews()).map((path) => rm(path)));
    use(published.mcp);
    expect(await assistant()).toBe("context_denied");
    expect(await reviews()).toEqual([]);

    use(published.app);
    started = [];
    const response = await price();
    expect(await response.json()).toEqual({ status: "ok", output: { note: "done" } });
    expect(started).toEqual([`panels.price@1 at ${LAUNCHER}, for a person`]);
    expect(await shown()).toBe(true);
    use({});
    expect(await screen()).toEqual(NO_SCREEN);
  },
);

/** The state of both plugins, so each entry meets the wrong bundle first. */
const pluginStates = async () =>
  (
    await admin.query(
      `select id,state,integrity_failed,context_revision,event_enabled_order,event_enabled_xact::text
         from weft.plugins where plugin_id=any($1)`,
      [[PANELS, SHEETS]],
    )
  ).rows;
const restore = async (rows: Awaited<ReturnType<typeof pluginStates>>) => {
  await admin.query("set session_replication_role=replica");
  try {
    for (const row of rows)
      await admin.query(
        `update weft.plugins set state=$2,integrity_failed=$3,context_revision=$4,
           event_enabled_order=$5,event_enabled_xact=$6::xid8 where id=$1`,
        [
          row.id,
          row.state,
          row.integrity_failed,
          row.context_revision,
          row.event_enabled_order,
          row.event_enabled_xact,
        ],
      );
  } finally {
    await admin.query("reset session_replication_role");
  }
};

/** Each reason to run no code: how it begins and ends, and the answers that differ from SHUT. */
const REASONS: Record<string, { answers?: object; begin: () => Promise<() => Promise<unknown>> }> =
  {
    ...Object.fromEntries(
      (["barrier_report_missing", "barrier_report_stale"] as const).map((status) => [
        status,
        {
          answers: {
            // These two name the reason, which the owner can repair.
            "Sales action": status,
            document: "Sales is off, so quotes are read only",
          },
          begin: async () => {
            vi.mocked(gate.targetBarrierStatus).mockResolvedValue(status);
            return async () =>
              vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
          },
        },
      ]),
    ),
    "plugin off": {
      // A plugin that is off is no recipient, so the event has nothing to deliver.
      answers: { "event of a contact": "complete", "flow of a contact": "plugin_disabled" },
      begin: async () => {
        for (const id of [PANELS, SHEETS])
          await changePlugin(business, company, owner, "disable", id);
        return async () => {
          for (const id of [PANELS, SHEETS])
            expect(await changePlugin(business, company, owner, "enable", id)).toEqual({
              answer: "enabled",
            });
        };
      },
    },
    "runner busy": {
      // Only the code waits: what needs no job goes on.
      answers: {
        ...OPEN,
        "action from a contact": [503, "unavailable"],
        "action from the menu": [503, "unavailable"],
        "contact tab": [`links of ${PANELS}`, SHEETS],
        "flow of a contact": "unavailable",
        document: "runner_busy",
        "event of a contact": "runner_busy",
      },
      begin: async () => {
        const start = vi.mocked(supervisor.startTargetSupervisor);
        const usual = start.getMockImplementation();
        start.mockRejectedValue(new RunnerError("runner_busy"));
        return async () => usual && start.mockImplementation(usual);
      },
    },
    "wrong bundle": {
      begin: async () => {
        const rows = await pluginStates();
        const { rows: codes } = await admin.query<{ code_digest: string }>(
          "select distinct code_digest from weft.private_plugin_packages where code_digest is not null",
        );
        const store = join(directory, "store");
        const names = (await readdir(store)).filter(
          (name) => codes.some((c) => name.startsWith(c.code_digest)) && !name.endsWith(".json"),
        );
        expect(names.length).toBeGreaterThan(0);
        const bytes = await Promise.all(names.map((name) => readFile(join(store, name))));
        const write = async (index: number, value: Buffer | string) => {
          await rm(join(store, names[index] as string), { force: true });
          await writeFile(join(store, names[index] as string), value, { mode: 0o444 });
        };
        for (const index of names.keys()) await write(index, "export const other = 1;\n");
        return async () => {
          for (const [index, value] of bytes.entries()) await write(index, value);
          await restore(rows);
        };
      },
    },
    "review of a restored copy": {
      begin: async () => {
        await admin.query("comment on schema weft_meta is 'review'");
        return () => admin.query("comment on schema weft_meta is null");
      },
    },
  };

it.each(Object.keys(REASONS))(
  "starts no job of a package with code on any entry of a published installation: %s",
  async (name) => {
    use(published.app);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const reason = REASONS[name] as (typeof REASONS)[string];
    const rows = await pluginStates();
    const end = await reason.begin();
    try {
      const { answers, jobsOf } = await enterAll(async () => {
        if (name === "wrong bundle") await restore(rows);
      });
      expect(answers).toEqual({ ...SHUT, ...reason.answers });
      expect(Object.values(jobsOf).flat()).toEqual([]);
    } finally {
      await end();
      log.mockRestore();
    }
    // The reason was the only one.
    expect((await price()).status).toBe(200);
  },
);

it("gives a screen only to a person who may start its operations, and one answer to all others", async () => {
  use(published.app);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const answers: Record<string, unknown> = {};
  const windows: Record<string, unknown> = {};
  const refused = async (name: string, request?: Parameters<typeof screen>[0]) => {
    answers[name] = await screen(request);
    // The second window has an answer of its own, and it is one too.
    if (!request?.headers && request?.as !== "") windows[name] = await sceneWindow(request);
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
    const second = await sceneWindow({ as });
    expect(second.status).toBe(200);
    expect(second.policy).toContain(`frame-src ${BASE}/plugins/${PANELS}/screens/guide;`);
    expect(second.body).toContain("Guide · Weft");
    expect((await sceneWindow({ as: "" })).status).toBe(403);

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
    answers["a person who was suspended"] = await screen({ as });
  } finally {
    await phase(null);
    log.mockRestore();
  }
  for (const [name, answer] of Object.entries(answers)) expect(answer, name).toEqual(NO_SCREEN);
  const [one, ...others] = Object.values(windows);
  expect(one).toMatchObject({ status: 404, policy: expect.stringContaining("frame-src 'none'") });
  expect(JSON.stringify(one)).toMatch(/Open it again from the screen/);
  for (const other of others) expect(other).toEqual(one);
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
  const { answers, jobsOf } = await enterAll();
  expect(answers).toEqual(OPEN);
  expect(jobsOf).toEqual({
    ...jobsAt(OWN),
    "Sales action": [`sales.products.list@1 at ${OWN}`],
  });
  expect(await assistant()).toBe("verified");
  started = [];
  expect((await price()).status).toBe(200);
  expect(started).toEqual([`panels.price@1 at ${OWN}, for a person`]);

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

it("installs any signed private package in a published installation", async () => {
  use(published.app);
  for (const [id, code] of [
    ["com.example.plain", "export {};\n"],
    ["com.example.words", null],
  ] as const) {
    expect(await install({ ...saluti, id, publisher: "bottega" }, code)).toEqual({
      answer: "installed",
    });
    for (const [change, answer] of [
      ["disable", "disabled"],
      ["enable", "enabled"],
      ["disable", "disabled"],
    ] as const)
      expect(await changePlugin(business, company, owner, change, id)).toEqual({ answer });
  }
  // Without the keys nothing private is installed.
  use({ ...published.app, WEFT_INTERACTIVE_PLUGIN_KEYS: "" });
  expect(await install({ ...saluti, id: "com.example.late", publisher: "bottega" })).toEqual({
    answer: "private_trust_unavailable",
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
    // The digest of an exam may hold these six digits by chance.
    expect(body.replace(/"digest":"[0-9a-f]{64}"/, "")).not.toMatch(/918273|secret-name/);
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
  expect(started).toEqual([`rates.check@1 at ${LAUNCHER}, for a person`]);
  expect(await send(marco, exam.digest)).toEqual([200, { status: "imported", version: 1 }]);
  expect(await send(marco, exam.digest)).toEqual([200, { status: "already_imported", version: 1 }]);
  const page = await readPluginsFor(owner);
  expect([...(page?.imports ?? [])]).toEqual([
    [RATES, [{ kind: "rates", version: 1, person: "Marco", importedAt: expect.any(Date) }]],
  ]);
});
