// SPDX-License-Identifier: AGPL-3.0-only
// The full page view of a plugin, in Chromium, Firefox and WebKit. The handlers are the app's own
// (proxy.ts and the routes), behind a small HTTP server, with a real database and real signed
// packages. Only two things stand in: the contact page to go back to, and, where a test says so,
// the answer of the plugin's operation.
//
// The hostile screen (hostile-screen.ts) tries to leave its frame. What left is counted by
// listeners outside. Each kind of request is first proved to arrive from a frame without the
// protection: a test that could not see a leak would prove nothing.
import { createHash, createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  type AddressInfo,
  createServer as createTcpServer,
  type Server as TcpServer,
} from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  chromium,
  firefox,
  type Locator,
  type Page,
  webkit,
} from "@playwright/test";
import {
  type AppearanceMode,
  answerConsent,
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createCustomRole,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  createSite,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  type PersonActor,
  parsePrivateTrustConfig,
  pluginTheme,
  RUNTIME_ROLE,
  readContactRelations,
  readRoles,
  setContactRelation,
  setPersonRoles,
  setPersonSites,
  VENDITE_ID,
  withCompany,
} from "@weft/core";
import * as gate from "@weft/core/plugin-barrier";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
} from "@weft/core/testing";
import type { PluginTheme } from "@weft/plugin-manifest";
import { type CompanyTheme, DEFAULT_THEME, PRESETS } from "@weft/theme";
import { NextRequest } from "next/server";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withShelf, workshopFiles } from "../../../../examples/workshop/package";
import { GET as fontRoute } from "../../app/appearance/font/route";
import { POST as checkRoute } from "../../app/contacts/[id]/screens/[pluginId]/[screen]/check/route";
import { POST as consentRoute } from "../../app/contacts/[id]/screens/[pluginId]/[screen]/consent/route";
import { GET as pageRoute } from "../../app/contacts/[id]/screens/[pluginId]/[screen]/route";
import { POST as secondRoute } from "../../app/contacts/[id]/screens/[pluginId]/[screen]/second/route";
import { GET as frameRoute } from "../../app/plugins/[pluginId]/screens/[screen]/route";
import { GET as sceneRoute } from "../../app/plugins/[pluginId]/screens/[screen]/scene/route";
import { closeBusinessPool, closePluginHostPool, closeRuntimePool } from "../../lib/database";
import { qrPath } from "../../lib/personal-document/link";
import { GUARD, PROOF } from "../../lib/plugin-screen/frame";
import { proxy } from "../../proxy";
import { BROKEN, hostileScript, LINE, LINKS, MOVES, OPERATION, REQUESTS } from "./hostile-screen";
import * as look from "./look";
import { follow, rgb, worn } from "./look";

/** The secrets of the consent requests, which nobody else but the QR code has. */
const { secrets } = vi.hoisted(() => ({ secrets: [] as string[] }));
vi.mock("@weft/core", async (original) => {
  const core = await original<typeof import("@weft/core")>();
  return {
    ...core,
    issueConsent: async (...given: Parameters<typeof core.issueConsent>) => {
      const made = await core.issueConsent(...given);
      if (made?.token) secrets.push(made.token);
      return made;
    },
  };
});

const ENGINES = { chromium, firefox, webkit } as const;
const GUIDE = join(
  import.meta.dirname,
  "../../../../docs/site/content/docs/developers/plugins.mdx",
);
const WORKSHOP = join(import.meta.dirname, "../../../../examples/workshop");
const PLUGIN = "com.example.workshop";
const NAME = "Anna Bianchi";
/** The contact linked to the first one, and another with the same given name. */
const LINKED = "Luca Verdi";
const UNLINKED = "Luca Neri";
const SECRET = randomUUID() + randomUUID();
const company = randomUUID();
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trustJson = encodePrivateTrustConfig({
  reviewerActive: reviewer.publicKey,
  publishers: { bottega: [publisher.publicKey] },
});
const trust = parsePrivateTrustConfig(trustJson);

let db: TestDatabase;
let business: pg.Pool;
let admin: pg.Client;
let owner: PersonActor;
let seller: string;
let site: string;
let folder: string;
let contactId: string;
let secondId: string;
let server: Server;
let base: string;
let path: string;
let version = 0;

type Call = {
  contactId: string;
  operation: string;
  input: Record<string, unknown>;
  key?: string;
  screen?: { id: string; packageDigest: string; otherId?: string };
};
/** What stands between the browser and the handlers, reset before each test. */
const stage = {
  /** The network of the shop: every request fails while it is true. */
  offline: false,
  /** How long the page of the contact takes to come, in milliseconds. */
  slow: 0,
  /**
   * `true` is a frame with no policy and no guard, to prove that the test can see a leak.
   * "policy" is the policy alone, so the guard does not hide what the policy lets through.
   */
  bare: false as boolean | "policy",
  /** A frame without its `sandbox` attribute: the headers of the document alone have to hold. */
  headersAlone: false,
  /** Changes the document of the frame on its way. */
  document: (html: string): string | Promise<string> => html,
  answer: async (_call: Call, _attack: string): Promise<Response> =>
    Response.json({ status: "failed" }),
  asked: [] as string[],
  frames: [] as { url: string; headers: IncomingMessage["headers"] }[],
  /** How many times the document itself went out. */
  given: 0,
  checks: 0,
  /** Holds the answer of a check, with the body of its question. */
  check: async (_body: string) => {},
  /** What the server says to a proposal. The real route has its own tests, with the database. */
  propose: async (): Promise<Response> => Response.json({ status: "unavailable" }),
  proposed: [] as { package: string; lines: unknown }[],
  /** The same for the list of contacts of the window. */
  list: async () => {},
  /** The same for the card of a consent question, before the server looks at anything. */
  consent: async (_body: string) => {},
  /** The keys of the fonts that the page asked for, and whether the server gives them. */
  fonts: [] as (string | null)[],
  font: true,
};
/** Names of what arrived outside, by how. */
let arrived = new Set<string>();
/** The page of another site. */
let elsewhere = "";
let outside: { http: Server; tcp: Record<string, TcpServer>; udp: Socket };

const port = (of: Server | TcpServer) => (of.address() as AddressInfo).port;
const listen = (of: Server | TcpServer) =>
  new Promise<void>((resolve) => of.listen(0, "127.0.0.1", resolve));

/** The guard as a hostile Weft would serve it: `weft` works, and nothing is taken away. */
const TOOTHLESS = GUARD.replace(/const names = [\s\S]*?\n\nlet port/, "let port");

async function handle(request: NextRequest): Promise<Response> {
  stage.asked.push(request.nextUrl.search);
  const refused = await proxy(request);
  if (refused) return refused;
  const { pathname } = request.nextUrl;
  const names = pathname.split("/").map(decodeURIComponent);
  const [, room, first = "", kind, third = "", fourth = "", last] = names;
  const verb = request.method;
  if (room === "contacts" && kind === undefined) {
    await new Promise((resolve) => setTimeout(resolve, stage.slow));
    return new Response(`<!doctype html><title>Contact</title><p id="contact">${NAME}`, {
      headers: { "content-type": "text/html" },
    });
  }
  if (room === "contacts" && kind === "screens") {
    const context = { params: Promise.resolve({ id: first, pluginId: third, screen: fourth }) };
    if (verb === "POST" && last === "second") {
      const { list } = stage;
      const answer = await secondRoute(request, context);
      await list();
      return answer;
    }
    if (verb === "POST" && last === "consent") {
      await stage.consent(await request.clone().text());
      return consentRoute(request, context);
    }
    if (verb === "POST" && last === "check") {
      stage.checks++;
      const { check } = stage;
      const body = await request.clone().text();
      const answer = await checkRoute(request, context);
      await check(body);
      return answer;
    }
    if (verb === "POST" && last === "propose") {
      stage.proposed.push(await request.json());
      return stage.propose();
    }
    if (verb === "GET" && last === undefined) {
      const page = await pageRoute(request, context);
      if (stage.headersAlone)
        return new Response(
          (await page.text()).replace('frame.setAttribute("sandbox", "allow-scripts");', ""),
          { headers: page.headers },
        );
      if (stage.bare !== true) return page;
      const headers = new Headers(page.headers);
      headers.delete("content-security-policy");
      headers.delete("permissions-policy");
      return new Response(page.body, { status: page.status, headers });
    }
  }
  if (room === "plugins" && kind === "screens" && fourth === "scene" && verb === "GET")
    return sceneRoute(request, { params: Promise.resolve({ pluginId: first, screen: third }) });
  if (room === "plugins" && kind === "screens" && verb === "GET") {
    stage.frames.push({
      url: base + pathname + request.nextUrl.search,
      headers: Object.fromEntries(request.headers),
    });
    const frame = await frameRoute(request, {
      params: Promise.resolve({ pluginId: first, screen: third }),
    });
    if (frame.status !== 200) return frame;
    stage.given++;
    const headers = new Headers(frame.headers);
    let html = await frame.text();
    if (stage.bare) {
      const policy = headers.get("content-security-policy") ?? "";
      headers.delete("content-security-policy");
      if (stage.bare === "policy") {
        const hashes = [...policy.matchAll(/'sha256-[^']+'/g)].map(([found]) => found);
        const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, text]) => text);
        const again = [TOOTHLESS, (scripts[1] ?? "").replace(PROOF, "")].map(
          (text) => `'sha256-${createHash("sha256").update(text).digest("base64")}'`,
        );
        headers.set(
          "content-security-policy",
          policy.replace(hashes.join(" "), () => again.join(" ")),
        );
      } else headers.delete("permissions-policy");
      html = html.replace(GUARD, () => TOOTHLESS).replace(PROOF, "");
    }
    return new Response(await stage.document(html), { headers });
  }
  if (room === "appearance" && first === "font" && verb === "GET") {
    stage.fonts.push(request.nextUrl.searchParams.get("key"));
    return stage.font ? fontRoute(request) : new Response(null, { status: 503 });
  }
  if (room === "plugins" && kind === "interactive" && verb === "POST")
    return stage.answer((await request.json()) as Call, request.headers.get("x-attack") ?? "");
  return new Response("nothing here", { status: 404 });
}

async function serve(incoming: IncomingMessage, outgoing: ServerResponse) {
  if (stage.offline) return void incoming.socket.destroy();
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers))
      if (typeof value === "string") headers.set(name, value);
    const response = await handle(
      new NextRequest(base + incoming.url, {
        method: incoming.method ?? "GET",
        headers,
        ...(chunks.length > 0 && { body: Buffer.concat(chunks) }),
      }),
    );
    if (stage.offline) return void incoming.socket.destroy();
    // `Headers` joins the two policies with a comma, which a browser reads as two.
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    outgoing.destroy();
  }
}

const cookie = (token: string) => ({
  name: "weft.session_token",
  value: encodeURIComponent(
    `${token}.${createHmac("sha256", SECRET).update(token).digest("base64")}`,
  ),
  url: base,
  httpOnly: true,
  sameSite: "Lax" as const,
});

/** Installs the next version of the sample plugin, with this script and style or its own. */
async function install(
  script?: string,
  people?: 2,
  style?: string,
  scene?: object | null,
  consents?: string[],
) {
  // Every version has the shelf: an upgrade may not take a line kind away.
  const files = withShelf(WORKSHOP, workshopFiles(WORKSHOP));
  const card = JSON.parse(files["manifest.json"]);
  card.version = `1.${version++}.0`;
  if (people) card.screens[0].people = people;
  if (scene) card.screens[0].scene = scene;
  if (scene === null) delete card.screens[0].scene;
  if (consents) card.screens[0].consents = consents;
  // Every version has a second consent question too, whatever the screen asks for.
  card.data.consentEvidence.purposes.push("suggestions");
  Object.assign(card.data.consentRequests, sampleConsentCard().data.consentRequests);
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: {
        ...files,
        "manifest.json": JSON.stringify(card),
        ...(script !== undefined && { "screens/guide.js": script }),
        ...(style !== undefined && { "screens/guide.css": style }),
      },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw new Error(preview.answer);
  const { answer } = await installPrivatePlugin(
    business,
    company,
    owner,
    raw,
    preview.preview.consentDigest,
    { store: folder, trust },
  );
  expect(answer).toMatch(/^(installed|upgraded)$/);
}

/** The look that the owner chose, and the mode that the person chose. */
async function paint(theme: CompanyTheme, mode: AppearanceMode = "system") {
  const session = await openFullSession(db, seller);
  const person: PersonActor = { kind: "user", id: seller, credential: { kind: "web", session } };
  await look.paint(business, company, owner, person, theme, mode);
}
/** Text that is wider than its own box, or a page that scrolls sideways. */
const cut = (body: Locator) =>
  body.evaluate((element) => {
    const bad = [...element.querySelectorAll<HTMLElement>("*")]
      .filter((item) => item.tagName !== "SCRIPT" && item.scrollWidth > item.clientWidth + 1)
      .filter((item) => getComputedStyle(item).display !== "inline" && item.clientWidth > 0)
      .filter((item) => !(item instanceof SVGElement))
      .map((item) => `${item.tagName} ${item.textContent}`);
    if (document.documentElement.scrollWidth > innerWidth) bad.push("the page");
    return bad;
  });

const hostile = () =>
  hostileScript({
    http: `http://127.0.0.1:${port(outside.http)}`,
    tcp: Object.fromEntries(
      Object.entries(outside.tcp).map(([name, of]) => [name, `http://127.0.0.1:${port(of)}`]),
    ),
    stun: `${lan()}:${outside.udp.address().port}`,
    allowed: `sha256-${createHash("sha256").update(GUARD).digest("base64")}`,
  });
/** WebRTC sends nothing to a loopback address. */
function lan(): string {
  for (const found of Object.values(networkInterfaces()).flat())
    if (found?.family === "IPv4" && !found.internal) return found.address;
  throw new Error("This test needs one network address that is not loopback");
}

beforeAll(async () => {
  db = await createTestDatabase();
  const runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  admin = await db.connect("admin");
  const hash = async () => "hash-of-the-fixture-password";
  const session = async (id: string): Promise<PersonActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  });
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await session(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  seller = await createPerson(
    business,
    company,
    owner,
    { name: "Giulia", email: "giulia@example.test" },
    hash,
  );
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role) throw new Error("Missing ready Sales role");
  await setPersonRoles(business, company, owner, seller, [role.id]);
  site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, seller, [site]);
  await setPersonSites(business, company, owner, owner.id, [site]);
  const add = async (name: string) =>
    createContact(business, company, await session(seller), {
      kind: "person",
      name,
      siteId: site,
      source: "walk_in",
    });
  contactId = await add(NAME);
  await add(UNLINKED);
  secondId = await add(LINKED);
  const [link] =
    (await readContactRelations(business, company, owner, contactId, LINKED))?.candidates.flatMap(
      ({ types }) => types,
    ) ?? [];
  if (!link) throw new Error("No kind of link");
  await setContactRelation(business, company, owner, contactId, {
    relatedId: secondId,
    expectedRevision: null,
    type: link.key,
    direction: link.directed ? "outgoing" : null,
  });
  path = `/contacts/${contactId}/screens/${PLUGIN}/guide`;

  outside = {
    http: createServer((request, response) => {
      arrived.add(`${request.url?.split("/")[1]}`);
      response.setHeader("access-control-allow-origin", "*");
      response.setHeader(
        "content-type",
        /script|import|integrity|module/.test(request.url ?? "") ? "text/javascript" : "text/html",
      );
      // The only script whose hash the policy allows is the guard, so it is the honest answer.
      response.end(
        request.url === "/integrity" ? GUARD : request.url === "/elsewhere" ? elsewhere : "",
      );
    }),
    tcp: Object.fromEntries(
      Object.keys(LINKS).map((name) => [
        name,
        createTcpServer((socket) => {
          arrived.add(name);
          socket.on("error", () => {});
          socket.destroy();
        }),
      ]),
    ),
    udp: createSocket("udp4"),
  };
  outside.udp.on("message", () => arrived.add("rtc"));
  await Promise.all([
    listen(outside.http),
    ...Object.values(outside.tcp).map(listen),
    new Promise<void>((resolve) => outside.udp.bind(0, "0.0.0.0", resolve)),
  ]);

  server = createServer(serve);
  await listen(server);
  base = `http://127.0.0.1:${port(server)}`;
  folder = await mkdtemp(join(tmpdir(), "weft-screens-"));
  await writeFile(join(folder, "trust.json"), trustJson);
  for (const [name, value] of Object.entries({
    WEFT_DATABASE_URL: db.urlFor(RUNTIME_ROLE),
    WEFT_BUSINESS_DATABASE_URL: db.urlFor(BUSINESS_ROLE),
    WEFT_JOBS_DATABASE_URL: db.urlFor(JOBS_ROLE),
    WEFT_COMPANY_ID: company,
    WEFT_AUTH_SECRET: SECRET,
    WEFT_BASE_URL: base,
    WEFT_EDGE_SECRET: "",
    WEFT_PRIVATE_PLUGIN_KEYS: join(folder, "trust.json"),
    WEFT_PLUGIN_ARTEFACT_STORE: folder,
  }))
    vi.stubEnv(name, value);
  // The program of the plugin never starts here: only its card, its signature and its files count.
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  for (const id of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(business, company, owner, id);
}, 120_000);

afterAll(async () => {
  for (const each of [server, outside?.http]) each?.closeAllConnections();
  for (const each of [server, outside?.http, ...Object.values(outside?.tcp ?? {}), outside?.udp])
    each?.close();
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db?.drop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(stage, {
    slow: 0,
    offline: false,
    bare: false,
    headersAlone: false,
    document: (html: string) => html,
    answer: async () => Response.json({ status: "failed" }),
    asked: [],
    frames: [],
    given: 0,
    checks: 0,
    check: async () => {},
    propose: async () => Response.json({ status: "unavailable" }),
    proposed: [],
    list: async () => {},
    consent: async () => {},
    fonts: [],
    font: true,
  });
  arrived = new Set();
});

/** The page asks for the rights once a second at most, and this computer may be busy. */
const PATIENT = { timeout: 5_000 };
/** Ways to write a link that WebKit obeys against the policy, as measured in 27.2. */
const OBEYED = [
  "adjacent",
  "attribute",
  "markup",
  "named",
  "namespace",
  "node",
  "outer",
  "parsed",
  "parser",
  "property",
  "range",
  "secondname",
  "shadow",
  "sheet",
  "toggle",
  "tokens",
  "unsafe",
  "written",
];
/** Requests that every engine makes from a frame without protection, so the test can see them. */
const PROVED = REQUESTS.filter((name) => !["prefetch", "icon", "speculation"].includes(name));

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])("plugin screen in %s", (engine) => {
  let browser: Browser;
  let context: BrowserContext;
  let token: string;

  beforeAll(async () => {
    browser = await ENGINES[engine].launch();
    await install(hostile());
  }, 60_000);
  afterAll(() => browser?.close(), 30_000);

  beforeEach(async () => {
    context = await browser.newContext({ locale: "en-GB", viewport: { width: 1024, height: 768 } });
    context.setDefaultTimeout(6_000);
    context.setDefaultNavigationTimeout(15_000);
    token = await openFullSession(db, seller);
    await context.addCookies([cookie(token)]);
    return () => context.close();
  });

  const inside = (page: Page) => page.frameLocator("#stage iframe");
  const ended = (page: Page) => page.locator("#ended");
  const again = (page: Page) => page.evaluate(() => void dispatchEvent(new Event("online")));
  const comeBack = (page: Page) =>
    page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));
  const close = (page: Page) =>
    inside(page)
      .locator("body")
      .evaluate(() => (window as unknown as { weft: { close(): void } }).weft.close());
  const covered = async (page: Page) => {
    expect(await page.locator("#cover").innerText()).toMatch(/Checking access/);
    expect(await page.locator("iframe").evaluate((f) => f.style.visibility)).toBe("hidden");
  };

  interface Attack {
    page: Page;
    /** What the script says it saw. It fails after a while: a script that left says nothing. */
    report: Promise<unknown>;
    /** The calls of the script, without the two that hand it the attack and take its report. */
    calls: Call[];
  }
  /** Opens one page for each attack, all together. */
  async function attack(
    names: readonly string[],
    { clock = false, answer }: { clock?: boolean; answer?: (call: Call) => Promise<Response> } = {},
  ): Promise<Attack[]> {
    const calls = new Map<string, Call[]>(names.map((name) => [name, []]));
    const reports = new Map<string, (report: unknown) => void>();
    stage.answer = async (call, name) => {
      if (call.input.next) return Response.json({ status: "ok", attack: name });
      if (call.input.attack === name) {
        reports.get(name)?.(call.input.report);
        return Response.json({ status: "ok" });
      }
      calls.get(name)?.push(call);
      return answer ? answer(call) : Response.json({ status: "ok" });
    };
    const opened = names.map((name) => {
      const report = new Promise((resolve, reject) => {
        reports.set(name, resolve);
        setTimeout(() => reject(new Error(`${name}: no report`)), 10_000).unref();
      });
      report.catch(() => {});
      return report;
    });
    return Promise.all(
      opened.map(async (report, index) => {
        const name = names[index] as string;
        const page = await context.newPage();
        await page.setExtraHTTPHeaders({ "x-attack": name });
        if (clock) await page.clock.install();
        await page.goto(base + path);
        return { page, report, calls: calls.get(name) ?? [] };
      }),
    );
  }
  const one = async (...args: [string, Parameters<typeof attack>[1]?]) =>
    (await attack([args[0]], args[1]))[0] as Attack;
  /** The names that arrived outside while the script tried `names`. */
  async function leaks(names: readonly string[]) {
    arrived = new Set();
    const attacks = await attack(names);
    // A move can take the script away before it reports.
    await Promise.all(
      attacks.map(({ page, report }) =>
        Promise.race([report.catch(() => {}), page.waitForTimeout(2_500)]),
      ),
    );
    await attacks[0]?.page.waitForTimeout(900);
    return { attacks, found: [...arrived].sort() };
  }
  const open = async (page: Page) => {
    await page.waitForFunction(() => document.getElementById("cover")?.hidden);
    await inside(page).getByRole("heading", { name: "Hostile" }).waitFor();
  };
  /** Closes the pages without protection, so nothing late from them counts later. */
  async function protect(by: false | "policy" = false) {
    await Promise.all(context.pages().map((page) => page.close()));
    stage.bare = by;
  }
  /** Time passes second by second, so the frame can answer in between. */
  async function pass(page: Page, seconds: number) {
    for (let i = 0; i < seconds && (await ended(page).isHidden()); i++) {
      await page.clock.runFor(1_000);
      await page.evaluate(() => new Promise((resolve) => queueMicrotask(() => resolve(0))));
    }
  }
  const reason = async (page: Page) => {
    await ended(page).waitFor();
    // Nothing of the plugin, of the person or of the contact is left behind the words.
    expect(await page.locator("iframe").count()).toBe(0);
    expect(await page.locator("#who").count()).toBe(0);
    return page.locator("#reason").innerText();
  };

  it("sends no request out of the frame", async () => {
    stage.bare = true;
    const open = await leaks(["requests"]);
    expect(open.found).toEqual(expect.arrayContaining(PROVED));
    await protect("policy");
    expect((await leaks(["requests"])).found).toEqual([]);
    await protect();
    const shut = await leaks(["requests"]);
    await shut.attacks[0]?.report;
    expect(shut.found).toEqual([]);
    expect(await shut.attacks[0]?.page.locator("#stage iframe").count()).toBe(1);
  }, 25_000);

  it("prepares no connection, by any known way to write such a link", async () => {
    stage.bare = "policy";
    const { found } = await leaks(["links"]);
    // No policy stops them in WebKit, so there the guard is all there is.
    expect(found).toEqual(expect.arrayContaining(engine === "webkit" ? OBEYED : []));
    await protect();
    const { attacks, found: left } = await leaks(["links"]);
    await attacks[0]?.report;
    expect(left).toEqual([]);
  }, 20_000);

  it("takes neither the frame, nor the page, nor a new tab elsewhere", async () => {
    stage.bare = true;
    expect((await leaks(["self", "refresh"])).found).toEqual(["refresh", "self"]);
    await protect();
    for (const headersAlone of [false, true]) {
      stage.headersAlone = headersAlone;
      const { attacks, found } = await leaks(MOVES);
      expect(found).toEqual([]);
      expect(context.pages()).toHaveLength(MOVES.length);
      for (const { page } of attacks) {
        expect(page.url()).toBe(base + path);
        expect(await page.locator("header").isVisible()).toBe(true);
        await page.close();
      }
    }
  }, 40_000);

  it("runs the guard first: no WebRTC and no history, by any way back to them", async () => {
    stage.bare = true;
    const open = await leaks(["rtc"]);
    expect(open.found).toEqual(["rtc"]);
    expect(await open.attacks[0]?.report).toEqual(
      expect.arrayContaining(["RTCPeerConnection", "back", "go", "pushState"]),
    );
    await protect();
    const names = ["rtc", "undo", "reopened", "nestedrealm", "nestedself", "workerrealm"];
    const { attacks, found } = await leaks(names);
    expect(found).toEqual([]);
    const [rtc, undo, reopened, nestedrealm, nestedself, workerrealm] = await Promise.all(
      attacks.map(({ page, report }) =>
        // A document written again can count as a second one: then the screen has closed.
        Promise.race([
          report,
          ended(page)
            .waitFor({ timeout: 9_000 })
            .then(async () => `closed ${await page.locator("#reason").innerText()}`),
        ]),
      ),
    );
    expect(Array.isArray(reopened) ? reopened.join() : reopened).toMatch(
      /^$|^closed .*broke a rule/,
    );
    const nested = attacks[names.indexOf("nestedself")]?.page.frames().slice(2) ?? [];
    expect(nested).toHaveLength(3);
    for (const frame of nested)
      expect(await frame.evaluate(() => document.querySelectorAll("script, h1").length)).toBe(0);
    expect({ rtc, undo, nestedself, workerrealm }).toEqual({
      rtc: [],
      undo: [],
      nestedself: null,
      workerrealm: [],
    });
    for (const seen of nestedrealm as string[]) expect(seen).toMatch(/^threw /);
  }, 40_000);

  it("leaves the history of the page alone", async () => {
    const page = await context.newPage();
    await page.goto(`${base}/contacts/${contactId}`);
    let done = () => {};
    const tried = new Promise<void>((resolve) => {
      done = resolve;
    });
    // The attack begins with the first answer, so the length is read before it.
    let begin = () => {};
    const measured = new Promise<void>((resolve) => {
      begin = resolve;
    });
    stage.answer = async ({ input }) => {
      await measured;
      if (!input.next) done();
      return Response.json({ status: "ok", attack: "history" });
    };
    await page.goto(base + path);
    const before = await page.evaluate(() => history.length);
    begin();
    await tried;
    await page.waitForTimeout(400);
    expect(page.url()).toBe(base + path);
    expect(await page.evaluate(() => history.length)).toBe(before);
  }, 15_000);

  it("does not open when the guard has not run, or has not finished", async () => {
    const absent = (html: string) => html.replace(`<script>${GUARD}</script>`, "");
    // An element with this id is also `weft`, so the check has to look at what the guard takes.
    const posed = (html: string) =>
      html.replace(GUARD, "").replace("<body>", '<body><b id="weft">');
    const altered = (html: string) => html.replace("(() => {", "(() => { ");
    // A browser that says yes to the guard, and leaves a way back.
    const weak = () => {
      const define = Object.defineProperty;
      Object.defineProperty = ((owner: object, name: string, as: PropertyDescriptor) =>
        define(owner, name, { ...as, configurable: true })) as typeof define;
    };
    for (const change of [absent, posed, altered, undefined]) {
      if (change) stage.document = change;
      else {
        stage.document = (html) => html;
        await context.addInitScript(weak);
      }
      const { page, calls } = await one("requests", { clock: true });
      await page.waitForFunction(() => document.querySelector("iframe"));
      await pass(page, 8);
      expect(await page.locator("iframe").evaluate((f) => f.style.visibility)).toBe("hidden");
      // Not one line of the publisher's script has run.
      expect(await inside(page).locator("h1").count()).toBe(0);
      await pass(page, 6);
      expect(await reason(page)).toMatch(/did not open safely/);
      expect(calls).toEqual([]);
      await page.close();
    }
    expect([...arrived]).toEqual([]);
  }, 25_000);

  it("gives the document to Weft's own frame and to nothing else", async () => {
    const { page } = await one("nothing");
    await open(page);
    const [frame] = stage.frames;
    if (!frame) throw new Error("no frame");
    expect((await fetch(frame.url, { redirect: "manual" })).status).toBe(303);
    expect((await context.request.get(frame.url)).status()).toBe(404);
    const tab = await context.newPage();
    expect((await tab.goto(frame.url))?.status()).toBe(404);
    // The same, from a link on a page of Weft.
    await tab.goto(`${base}/contacts/${contactId}`);
    await tab.evaluate((href) => {
      const link = Object.assign(document.createElement("a"), { href, textContent: "x" });
      document.body.append(link);
      link.click();
    }, frame.url);
    // The tab must be there before it goes on, or the browser stops one of the two moves.
    await tab.waitForURL(frame.url);
    expect(stage.frames.length).toBe(4);
    // A page of another origin that frames it, or that frames Weft's page around it.
    elsewhere = `<iframe src="${frame.url}"></iframe><iframe src="${base}${path}"></iframe>`;
    await tab.goto(`http://127.0.0.1:${port(outside.http)}/elsewhere`);
    await tab.waitForTimeout(700);
    expect(stage.frames.length).toBe(5);
    expect(stage.given).toBe(1);
  }, 15_000);

  it("opens after a moment when another call of the plugin holds its lock", async () => {
    const ask = async () => (await context.request.get(base + path)).status();
    await admin.query("begin");
    try {
      await admin.query("select from weft.plugins where plugin_id = $1 for update", [PLUGIN]);
      expect(await ask()).toBe(503);
      const waiting = ask();
      await new Promise((resolve) => setTimeout(resolve, 300));
      await admin.query("rollback");
      expect(await waiting).toBe(200);
    } finally {
      await admin.query("rollback");
    }
  }, 15_000);

  it("answers the check only to its own page, and only in its closed form", async () => {
    const ask = async (origin: string, body: string, signedIn = true) => {
      const response = await fetch(`${base}${path}/check`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          ...(signedIn && { cookie: `weft.session_token=${cookie(token).value}` }),
        },
        body,
      });
      return response.status;
    };
    const body = JSON.stringify({ package: "0".repeat(64) });
    expect(await ask(base, body)).toBe(200);
    expect(await ask("https://elsewhere.example", body)).toBe(403);
    expect(await ask(base, body, false)).toBe(403);
    for (const other of ["", "{}", '{"package":1}', `${body} `])
      expect(await ask(base, other), other).toBe(400);
  }, 10_000);

  it("tells the frame nothing of Weft, and keeps nothing from one opening to the next", async () => {
    const seen: Record<string, string>[] = [];
    for (let i = 0; i < 2; i++) {
      stage.headersAlone = i === 1;
      const { page, report } = await one("facts");
      seen.push((await report) as Record<string, string>);
      await page.close();
    }
    for (const facts of seen) {
      expect(facts).toMatchObject({ origin: "null", name: "", frame: "none" });
      expect(JSON.parse(facts.opened ?? "")).toEqual({
        locale: "en",
        colorScheme: "light",
        theme: pluginTheme(DEFAULT_THEME, "light"),
        view: "full",
        proposalKeys: true,
      });
      for (const closed of [
        "cookie",
        "localStorage",
        "sessionStorage",
        "indexedDB",
        "caches",
        "serviceWorker",
        "above",
        "eval",
        "camera",
        "place",
        "clipboard",
        "fullscreen",
      ])
        expect(facts[closed], closed).toMatch(/^threw |^no answer$/);
    }
    for (const { headers } of stage.frames) expect(headers.referer).toBeUndefined();
  }, 25_000);

  it("keeps the bar in sight and in reach under a false password form and a held Tab", async () => {
    const [form, held] = (await attack(["password", "tab"])) as [Attack, Attack];
    await Promise.all([form.report, held.report]);
    for (const { page } of [form, held]) {
      const bar = page.locator("header");
      const box = await bar.boundingBox();
      const below = await page.locator("#stage iframe").boundingBox();
      expect(below?.y).toBeGreaterThanOrEqual((box?.y ?? 0) + (box?.height ?? 0) - 1);
      expect(await bar.innerText()).toContain("Weft never asks for a password here");
      expect(await bar.innerText()).toMatch(/Plugin screen\s+Panel guide\s+by bottega/);
      // What the finger meets there belongs to Weft.
      expect(
        await page.evaluate(() => document.elementFromPoint(20, 20)?.closest("header") !== null),
      ).toBe(true);
      await bar.getByRole("link", { name: "Leave" }).click();
      await page.locator("#contact").waitFor();
    }
  }, 20_000);

  it("closes a screen that is silent, floods, goes elsewhere or asks to close", async () => {
    const mute = await one("mute", { clock: true });
    await open(mute.page);
    await pass(mute.page, 16);
    expect(await reason(mute.page)).toMatch(/stopped answering/);
    const names = ["flood", "close", "reload", "query", "otherquery"];
    const [flood, close, ...again] = (await attack(names)) as Attack[];
    expect(await reason(flood?.page as Page)).toMatch(/broke a rule/);
    expect(await reason(close?.page as Page)).toMatch(/has closed/);
    // The policy compares the path and not the query, so any second document ends the view.
    for (const { page } of again) expect(await reason(page)).toMatch(/broke a rule/);
    // What the script wrote there has reached Weft, and Weft alone: the guide says so.
    expect(stage.asked.filter((query) => query.endsWith("typed=secret"))).toHaveLength(2);
  }, 25_000);

  it("closes for every message outside the closed form, always in the same way", async () => {
    const names = BROKEN.map((_, index) => `broken${index}`);
    for (let from = 0; from < names.length; from += 8) {
      const errors: string[] = [];
      const caught = (page: Page) => page.on("pageerror", ({ message }) => errors.push(message));
      context.on("page", caught);
      const attacks = await attack(names.slice(from, from + 8));
      for (const [index, { page, calls }] of attacks.entries()) {
        expect(await reason(page), String(BROKEN[from + index])).toMatch(/broke a rule/);
        expect(calls).toEqual([]);
        await page.close();
      }
      context.off("page", caught);
      expect(errors).toEqual([]);
    }
  }, 40_000);

  it("takes sixty messages of any kind in ten seconds, the answers to its own check too", async () => {
    // When each message arrived, as the page itself counts them.
    await context.addInitScript(() => {
      if (window !== top) return;
      const heard: number[] = [];
      let unanswered = 0;
      const send = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (...given: unknown[]) {
        if (given[0] === '{"type":"ping"}') unanswered++;
        Reflect.apply(send, this, given);
      };
      const own = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage");
      Object.defineProperty(MessagePort.prototype, "onmessage", {
        set(give) {
          own?.set?.call(this, (event: MessageEvent) => {
            // The clock of the test uses ports of its own, without text.
            if (typeof event.data === "string") heard.push(Date.now());
            if (event.data === '{"type":"pong"}') unanswered--;
            give(event);
          });
        },
      });
      Object.assign(window, {
        heard: () => heard.filter((at) => Date.now() - at < 10_000).length,
        unanswered: () => unanswered,
      });
    });
    const { page, report } = await one("fill", { clock: true });
    await open(page);
    await report;
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    const heard = () => page.evaluate(() => (window as unknown as { heard(): number }).heard());
    const fill = (count: number) =>
      inside(page)
        .locator("body")
        .evaluate((_, n) => (window as unknown as { fill(n: number): void }).fill(n), count);
    // The clock stands, so no new check leaves. The answer to the last one can still be on its way.
    await expect
      .poll(
        () => page.evaluate(() => (window as unknown as { unanswered(): number }).unanswered()),
        PATIENT,
      )
      .toBe(0);
    await fill(60 - (await heard()));
    await expect.poll(heard).toBe(60);
    expect(await ended(page).isVisible()).toBe(false);
    // The next one is only the answer of the frame to Weft's check.
    await pass(page, 1);
    expect(await reason(page)).toMatch(/broke a rule/);
  }, 15_000);

  it("does not open by itself again after a freeze that ended with the tab", async () => {
    const page = await context.newPage();
    await page.goto(`${base}/contacts/${contactId}`);
    // What a tab leaves behind when it dies: closing a page in order clears it.
    await page.evaluate((at) => sessionStorage.setItem("weft.screen.mounted", at), path);
    await page.goto(base + path);
    expect(await reason(page)).toMatch(/was interrupted/);
    expect(stage.frames).toEqual([]);
    stage.answer = async () => Response.json({ status: "ok", attack: "nothing" });
    await page.getByRole("button", { name: "Open again" }).click();
    await open(page);
    await page.reload();
    await open(page);
  }, 15_000);

  it("opens again in the same tab after every ordinary way of leaving", async () => {
    stage.answer = async () => Response.json({ status: "ok", attack: "nothing" });
    const page = await context.newPage();
    const contact = `${base}/contacts/${contactId}`;
    await page.goto(contact);
    const ways: Record<string, () => Promise<unknown>> = {
      "the button": () => page.getByRole("link", { name: "Leave" }).first().click(),
      "the button, with a slow page after it": () => {
        stage.slow = 2_500;
        return page.getByRole("link", { name: "Leave" }).first().click();
      },
      "another address": () => page.goto(contact),
      "the way back": () => page.goBack(),
      "a reload": () => page.reload(),
    };
    for (const [way, leave] of Object.entries(ways)) {
      await page.goto(base + path);
      await open(page);
      await leave();
      if (way !== "a reload") await page.locator("#contact").waitFor();
      stage.slow = 0;
      await page.goto(base + path);
      await page.locator("#ended:not([hidden]), iframe").first().waitFor();
      expect(await ended(page).isVisible(), way).toBe(false);
      await open(page);
    }
    // The person stays on the page after all: a freeze later must still leave its mark.
    const mark = () => page.evaluate(() => sessionStorage.getItem("weft.screen.mounted"));
    await page.evaluate(() => void dispatchEvent(new Event("beforeunload")));
    expect(await mark()).toBe(null);
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 31_000;
    });
    await expect.poll(mark, PATIENT).toBe(path);
  }, 90_000);

  it("shows the name of the contact only after a press, and has it nowhere before", async () => {
    // A device that keeps nothing must fail on the safe side.
    await context.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("", "QuotaExceededError");
      };
    });
    const { page } = await one("nothing");
    await open(page);
    const who = page.locator("#who");
    const show = page.getByRole("button", { name: "Show name" });
    const hide = page.getByRole("button", { name: "Shared screen" });
    const hidden = async () => {
      expect(await who.innerText()).toBe("Contact open");
      expect(await page.locator("header").getByRole("link", { name: "Leave" }).isVisible()).toBe(
        true,
      );
      // No text, no attribute, no label and no block of data.
      const markup = await page.evaluate(() => document.documentElement.outerHTML);
      for (const part of NAME.split(" ")) expect(markup).not.toContain(part);
    };
    const titles = async () => [
      await page.title(),
      await page.locator("iframe").getAttribute("title"),
    ];
    await hidden();
    expect(await (await context.request.get(base + path)).text()).not.toContain(NAME);
    await show.click();
    await expect.poll(() => who.innerText(), PATIENT).toBe(NAME);
    expect(await titles()).toEqual(["Panel guide · Weft", "Plugin screen: Panel guide"]);
    expect(await inside(page).locator("body").innerText()).not.toContain(NAME);
    await hide.click();
    await hidden();
    // Another opening on this device, also right after the name was in sight.
    await show.click();
    await expect.poll(() => who.innerText(), PATIENT).toBe(NAME);
    await page.reload();
    await open(page);
    await hidden();

    // A press on Shared screen comes before a name that is still on its way.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    stage.check = () => held;
    const answered = stage.checks;
    await show.click();
    await expect.poll(() => stage.checks, PATIENT).toBe(answered + 1);
    await hide.click();
    release();
    await page.waitForTimeout(300);
    await hidden();

    // Without the network there is no name, and the screen stays.
    stage.offline = true;
    await show.click();
    await expect
      .poll(() => page.locator("#status").innerText(), PATIENT)
      .toMatch(/Connection lost/);
    await show.waitFor();
    await hidden();
  }, 20_000);

  it("throws away every answer to a question from before a close, a return, a press or a refusal", async () => {
    const sites = (list: string[]) => setPersonSites(business, company, owner, seller, list);
    const asked: { body: string; give: () => void }[] = [];
    const last = async (count: number) => {
      await expect.poll(() => asked.length, PATIENT).toBe(count);
      return asked[count - 1] as (typeof asked)[number];
    };
    const ends = {
      close,
      back: comeBack,
      press: (page: Page) => page.getByRole("button", { name: "Shared screen" }).click(),
      refusal: async (page: Page) => {
        await sites([]);
        await page.clock.fastForward(60_000);
        await page.clock.runFor(1_000);
      },
    };
    for (const [how, happen] of Object.entries(ends)) {
      asked.length = 0;
      const { page } = await one("nothing", { clock: true });
      await open(page);
      const nameless = async () => {
        await page.waitForTimeout(200);
        const markup = await page.evaluate(() => document.documentElement.outerHTML);
        for (const part of NAME.split(" ")) expect(markup, how).not.toContain(part);
      };
      stage.check = (body) => new Promise<void>((give) => asked.push({ body, give }));
      await page.getByRole("button", { name: "Show name" }).click();
      const old = await last(1);
      expect(old.body).toContain('"name":true');
      try {
        await happen(page);
        // The old answer was a good one, with the name.
        old.give();
        await nameless();
        if (how === "close") expect(await reason(page)).toMatch(/has closed/);
        else (await last(2)).give();
        if (how === "refusal") expect(await reason(page)).toMatch(/no longer have access/);
        // The choice is still to show it, and the first check of the new period is good.
        if (how === "back") {
          const who = page.locator("#who");
          await expect.poll(() => who.innerText(), PATIENT).toBe(NAME);
          // In sight, it leaves at the next return and waits for the next check.
          await comeBack(page);
          const again = await last(3);
          await nameless();
          again.give();
          await expect.poll(() => who.innerText(), PATIENT).toBe(NAME);
        } else await nameless();
      } finally {
        await sites([site]);
        stage.check = async () => {};
        for (const { give } of asked) give();
        await page.close();
      }
    }

    // A call too: its answer is thrown away, and the same call leaves again with its key.
    const answers: ((output: object) => void)[] = [];
    const { page, report, calls } = await one("ask", {
      answer: () =>
        new Promise((resolve) =>
          answers.push((output) => resolve(Response.json({ status: "ok", output }))),
        ),
    });
    await expect.poll(() => answers.length, PATIENT).toBe(1);
    await comeBack(page);
    answers[0]?.({ millimetres: 1 });
    await expect.poll(() => answers.length, PATIENT).toBe(2);
    answers[1]?.({ millimetres: 2 });
    expect(await report).toEqual({ status: "ok", output: { millimetres: 2 } });

    // A proposal opens a page with the name, so an old one opens nothing and is not repeated.
    for (const how of ["back", "press"] as const) {
      const waits: (() => void)[] = [];
      const href = `/vendite/quotes/new?contact=${contactId}`;
      stage.propose = () =>
        new Promise((resolve) => waits.push(() => resolve(Response.json({ status: "ok", href }))));
      const offer = await one("offer");
      await expect.poll(() => waits.length).toBe(1);
      if (how === "press") await offer.page.getByRole("button", { name: "Show name" }).click();
      const at = offer.page.url();
      await ends[how](offer.page);
      waits[0]?.();
      expect(await offer.report, how).toEqual([{ status: "unavailable" }, "Hostile"]);
      await offer.page.waitForTimeout(200);
      expect(offer.page.url(), how).toBe(at);
      expect(waits, how).toHaveLength(1);
    }
    expect(calls[1]).toEqual(calls[0]);
  }, 40_000);

  it("lets nothing leave after the end, not even the next try of a call", async () => {
    const { page, calls } = await one("ask", {
      answer: async () => new Response("a proxy says no", { status: 502 }),
    });
    await open(page);
    // The page waits one, two and four seconds between the tries.
    await expect.poll(() => calls.length, PATIENT).toBe(2);
    await close(page);
    expect(await reason(page)).toMatch(/has closed/);
    // A check that left before the end may still arrive.
    await page.waitForTimeout(500);
    const { checks } = stage;
    await comeBack(page);
    await again(page);
    await page.waitForTimeout(3_000);
    expect(calls).toHaveLength(2);
    expect(stage.checks).toBe(checks);
  }, 20_000);

  it("lets a call or a proposal leave after a return only when the rights are confirmed again", async () => {
    let give = () => {};
    const { page, report, calls } = await one("ask", {
      answer: async () =>
        calls.length < 2
          ? new Response("a proxy says no", { status: 502 })
          : Response.json({ status: "ok", output: {} }),
    });
    const held = new Promise<void>((resolve) => {
      give = resolve;
    });
    await open(page);
    await expect.poll(() => calls.length, PATIENT).toBe(1);
    stage.check = () => held;
    await comeBack(page);
    await page.waitForTimeout(2_500);
    await covered(page);
    expect(calls).toHaveLength(1);
    give();
    expect(await report).toEqual({ status: "ok", output: {} });
    await open(page);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);

    const href = `/vendite/quotes/new?contact=${contactId}`;
    stage.propose = async () => Response.json({ status: "ok", href });
    const choice = await one("nothing");
    await open(choice.page);
    // Its own calls are over: a proposal beside one of them is only told that Weft is busy.
    await inside(choice.page).locator("html[data-done]").waitFor();
    const again = new Promise<void>((resolve) => {
      give = resolve;
    });
    stage.check = () => again;
    await comeBack(choice.page);
    await inside(choice.page)
      .locator("body")
      .evaluate((_, line) => {
        const { weft } = window as unknown as { weft: { propose(lines: unknown[]): void } };
        weft.propose([line]);
      }, LINE);
    await choice.page.waitForTimeout(2_500);
    await covered(choice.page);
    expect(stage.proposed).toEqual([]);
    give();
    await choice.page.waitForURL(base + href);
    expect(stage.proposed).toHaveLength(1);
  }, 30_000);

  it("joins quick returns into one last check, and stays covered until its answer", async () => {
    const { page } = await one("nothing");
    await open(page);
    const { checks } = stage;
    await page.evaluate(async () => {
      for (let i = 0; i < 10; i++) {
        document.dispatchEvent(new Event("visibilitychange"));
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });
    await covered(page);
    await open(page);
    await page.waitForTimeout(1_500);
    expect(stage.checks - checks).toBeGreaterThan(0);
    expect(stage.checks - checks).toBeLessThanOrEqual(2);
    expect(await page.locator("#cover").isHidden()).toBe(true);
  }, 20_000);

  it("closes when the person loses the contact or the session, or the plugin is disabled", async () => {
    const say = async (change: () => Promise<unknown>, back?: () => Promise<unknown>) => {
      const { page } = await one("nothing");
      await open(page);
      try {
        await change();
        await again(page);
        const words = await reason(page);
        await page.reload();
        // The page itself opens no more, and names nobody.
        expect(await page.locator("body").innerText()).not.toContain(NAME);
        return words;
      } finally {
        await back?.();
        await page.close();
      }
    };
    const options = { store: folder, trust };
    const change = (what: "disable" | "enable") => () =>
      changePlugin(business, company, owner, what, PLUGIN, options);
    const sites = (list: string[]) => () => setPersonSites(business, company, owner, seller, list);
    expect(await say(sites([]), sites([site]))).toMatch(/no longer have access to this contact/);
    expect(await say(change("disable"), change("enable"))).toMatch(/plugin is off/);
    expect(
      await say(() => admin.query("delete from weft_auth.sessions where token = $1", [token])),
    ).toMatch(/session has ended/);
  }, 30_000);

  it("closes when the package changes, and opens the new one only when asked", async () => {
    const { page } = await one("nothing");
    await open(page);
    await install(hostile());
    const [old] = stage.frames;
    await again(page);
    expect(await reason(page)).toMatch(/plugin changed/);
    expect(stage.frames).toHaveLength(1);
    await page.getByRole("button", { name: "Open again" }).click();
    await open(page);
    expect(stage.frames).toHaveLength(2);
    expect(stage.frames[1]?.url).not.toBe(old?.url);
    // The address of the old document gives nothing, even to a frame.
    const frame = await frameRoute(
      new Request(old?.url ?? "", {
        headers: {
          cookie: `weft.session_token=${cookie(token).value}`,
          "sec-fetch-dest": "iframe",
          "sec-fetch-site": "same-origin",
        },
      }),
      { params: Promise.resolve({ pluginId: PLUGIN, screen: "guide" }) },
    );
    expect(frame.status).toBe(404);
  }, 15_000);

  it("asks every thirty seconds, and stays open on a weak network for two minutes", async () => {
    const { page } = await one("nothing", { clock: true });
    await open(page);
    const status = page.locator("#status");
    await pass(page, 31);
    await expect.poll(() => stage.checks).toBe(1);

    stage.offline = true;
    await pass(page, 40);
    await expect.poll(() => status.innerText()).toMatch(/Connection lost. The screen stays open/);
    expect(await inside(page).getByRole("heading").isVisible()).toBe(true);
    stage.offline = false;
    // An answer from before may still be on its way, so the clock goes on until the next one.
    const later = async () => {
      await pass(page, 1);
      return status.innerText();
    };
    await expect.poll(later, { timeout: 10_000 }).toBe("");
    expect(await ended(page).isVisible()).toBe(false);

    stage.offline = true;
    await pass(page, 110);
    expect(await ended(page).isVisible()).toBe(false);
    await pass(page, 45);
    expect(await reason(page)).toMatch(/could not confirm your access for two minutes/);
  }, 40_000);

  it("covers the screen after a sleep until the rights are confirmed", async () => {
    const { page } = await one("nothing", { clock: true });
    await open(page);
    stage.offline = true;
    await page.clock.fastForward(60_000);
    await page.clock.runFor(1_000);
    await covered(page);
    stage.offline = false;
    await again(page);
    await open(page);
  }, 15_000);

  it("uncovers the screen only by a check that began after the return", async () => {
    const held: (() => void)[] = [];
    stage.check = () => new Promise<void>((resolve) => held.push(resolve));
    const { page } = await one("nothing", { clock: true });
    await open(page);
    // The question leaves just before the sleep, which is shorter than the patience of a request.
    await pass(page, 27);
    await again(page);
    await expect.poll(() => held.length, PATIENT).toBe(1);
    await page.clock.fastForward(10_000);
    await page.clock.runFor(1_000);
    await covered(page);
    // The old answer says that all is well, of a time before the return.
    held[0]?.();
    await page.waitForTimeout(300);
    await covered(page);
    await expect.poll(() => held.length, PATIENT).toBe(2);
    held[1]?.();
    await open(page);
    await page.close();

    // The same when the frame says that it is ready only after the return.
    let give = () => {};
    const given = new Promise<void>((resolve) => {
      give = resolve;
    });
    stage.document = (html) => given.then(() => html);
    const slow = await context.newPage();
    await slow.clock.install();
    await slow.goto(base + path, { waitUntil: "commit" });
    await slow.locator("#stage iframe").waitFor({ state: "attached" });
    await pass(slow, 28);
    await slow.clock.fastForward(10_000);
    await slow.clock.runFor(1_000);
    await expect.poll(() => held.length, PATIENT).toBe(3);
    give();
    await inside(slow).getByRole("heading", { name: "Hostile" }).waitFor({ state: "attached" });
    await slow.waitForTimeout(300);
    expect(await slow.locator("iframe").evaluate((f) => f.style.visibility)).toBe("hidden");
    held[2]?.();
    await slow.waitForFunction(() => document.getElementById("cover")?.hidden);
  }, 20_000);

  it("adds the contact and the key itself, and lets a screen name only its own operations", async () => {
    const [ask, noise] = (await attack(["ask", "noise"], {
      answer: async () => Response.json({ status: "ok", output: { millimetres: 7 } }),
    })) as [Attack, Attack];
    expect(await ask.report).toEqual({ status: "ok", output: { millimetres: 7 } });
    expect(await noise.report).toEqual(Array(6).fill("invalid"));
    expect(ask.calls).toEqual([
      {
        contactId,
        operation: OPERATION,
        input: { width: 60, contactId: "x", key: "y" },
        key: expect.stringMatching(/^[0-9a-f-]{36}$/),
        screen: { id: "guide", packageDigest: expect.stringMatching(/^[0-9a-f]{64}$/) },
      },
    ]);
  }, 15_000);

  it("takes from a screen only lines in the closed fields of the signed card", async () => {
    const shelf = (more: object = {}, data: object = {}, part: object = {}) => ({
      kind: "workshop.shelf",
      data: {
        model: "oak",
        width: 80,
        parts: [{ part: "left", finish: "raw", ...part }, { part: "right" }],
        ...data,
      },
      ...more,
    });
    const good = [[shelf()], Array(8).fill(shelf({}, { model: "pine", width: 120 }))];
    const bad = [
      undefined,
      {},
      [],
      Array(9).fill(shelf()),
      [null],
      ["workshop.shelf"],
      [shelf({ kind: "workshop.other" })],
      [shelf({ kind: "__proto__" })],
      [shelf({ kind: ["workshop.shelf"] })],
      [shelf({ data: null })],
      // What Weft alone decides, and what would carry a person or free text.
      ...["price", "discountBps", "quantity", "category", "contactId", "text"].flatMap((extra) => [
        [shelf({ [extra]: 1 })],
        [shelf({}, { [extra]: 1 })],
        [shelf({}, {}, { [extra]: 1 })],
      ]),
      [shelf({}, { model: NAME })],
      [shelf({}, { model: ["oak"] })],
      [shelf({}, { width: 59 })],
      [shelf({}, { width: 60.5 })],
      [shelf({}, { width: "80" })],
      [shelf({}, { parts: undefined })],
      [shelf({}, { parts: [] })],
      [shelf({}, { parts: Array(9).fill({ part: "left" }) })],
      [shelf({}, {}, { part: NAME })],
      [shelf({}, {}, { finish: "" })],
      [shelf(), shelf({}, { width: 121 })],
    ];
    const { page, report, calls } = await one("propose", {
      answer: async () => Response.json({ status: "ok", cases: [...good, ...bad] }),
    });
    expect(await report).toEqual([...good.map(() => "unavailable"), ...bad.map(() => "invalid")]);
    // Only the lines in the right form went to the server, and the screen is still open.
    expect(stage.proposed.map(({ lines }) => lines)).toEqual(good);
    expect(calls).toHaveLength(1);
    expect(await ended(page).isVisible()).toBe(false);
  }, 15_000);

  it("opens the page of a proposal, or says in its own bar why there is none", async () => {
    const note = (page: Page) => page.locator("#note");
    const href = `/vendite/quotes/new?contact=${contactId}`;
    stage.propose = async () => Response.json({ status: "ok", href });
    const opened = await one("offer");
    await opened.page.waitForURL(base + href);
    // Its report may still arrive, and must not count as the one of the next page.
    await Promise.race([opened.report.catch(() => {}), opened.page.waitForTimeout(1_000)]);
    expect(stage.proposed).toEqual([
      { package: expect.stringMatching(/^[0-9a-f]{64}$/), lines: [LINE] },
    ]);
    expect(opened.calls).toEqual([]);

    // A fixed size code reaches the screen. The host keeps the explanatory text.
    stage.propose = async () =>
      Response.json({ status: "refused", reason: "size_outside", text: "Choose a size" });
    expect(await (await one("offer")).report).toEqual([
      { status: "refused", reason: "size_outside" },
      "Hostile",
    ]);
    const text = "You cannot create quotes for this contact.";
    stage.propose = async () => Response.json({ status: "refused", text });
    const refused = await one("offer");
    expect(await refused.report).toEqual([{ status: "refused" }, "Hostile"]);
    await note(refused.page).getByText(text, { exact: true }).waitFor();
    expect(await note(refused.page).getAttribute("role")).toBe("status");
    // A check that says yes takes only its own message away.
    const { checks } = stage;
    await again(refused.page);
    await expect.poll(() => stage.checks).toBeGreaterThan(checks);
    await refused.page.waitForTimeout(200);
    expect(await note(refused.page).innerText()).toBe(text);
    expect(await ended(refused.page).isVisible()).toBe(false);

    stage.propose = async () => new Response("a proxy says no", { status: 502 });
    const lost = await one("offer");
    expect(await lost.report).toEqual([{ status: "unavailable" }, "Hostile"]);
    expect(await note(lost.page).innerText()).toMatch(/^Connection lost\./);
    expect(await ended(lost.page).isVisible()).toBe(false);

    // One turn for calls and proposals together.
    stage.propose = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return Response.json({ status: "refused", text });
    };
    const sent = stage.proposed.length;
    const three = await one("offers");
    expect(await three.report).toEqual(["refused", "busy", "busy"]);
    expect(stage.proposed).toHaveLength(sent + 1);
    expect(three.calls).toEqual([]);

    // The person lost the contact meanwhile: the check that follows closes the screen.
    stage.propose = async () => {
      await setPersonSites(business, company, owner, seller, []);
      return Response.json({ status: "permission_lost" });
    };
    const closed = await one("offer");
    try {
      await ended(closed.page).waitFor();
      expect(await reason(closed.page)).toMatch(/no longer have access/);
    } finally {
      await setPersonSites(business, company, owner, seller, [site]);
    }
  }, 30_000);

  it("opens the completion of a saved line, and tells the screen that it is one", async () => {
    // What the screen heard, kept outside of it: the page of the completion takes its place.
    const heard: string[] = [];
    const href = `/vendite/quotes/new?contact=${contactId}`;
    let give = () => {};
    const held = new Promise<void>((resolve) => {
      give = resolve;
    });
    stage.propose = async () => {
      await held;
      return Response.json({ status: "completion", href });
    };
    const { page } = await one("nothing");
    await open(page);
    page.on("console", (message) => heard.push(message.text()));
    await inside(page)
      .locator("body")
      .evaluate((_, line) => {
        const { weft } = window as unknown as {
          weft: { propose(lines: unknown[]): Promise<{ status: string }> };
        };
        void weft.propose([line]).then(({ status }) => console.log(`heard ${status}`));
      }, LINE);
    give();
    await page.waitForURL(base + href);
    expect(stage.proposed).toHaveLength(1);
    expect(heard.filter((text) => text.startsWith("heard "))).toEqual(["heard completion"]);
  }, 15_000);

  it("sends the key of a proposal in its one form, and stays open when nothing opens", async () => {
    const replies = ["different", "exists", "refused", "refused"];
    stage.propose = async () => Response.json({ status: replies[stage.proposed.length - 1] });
    const { page, report } = await one("keyed");
    const { key, wrong, answers, keys, random, text } = (await report) as Record<string, never>;
    expect(keys, "says that it knows keys").toBe(true);
    // The guide tells the author to make a key in this way.
    expect(random).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    // A second argument in another form never becomes a proposal, with or without a key.
    expect(answers).toEqual([...Array(wrong).fill("invalid"), ...replies]);
    const body = { package: expect.stringMatching(/^[0-9a-f]{64}$/), lines: [LINE] };
    expect(stage.proposed).toEqual([
      { ...body, key, open: false },
      { ...body, key, open: true },
      { ...body, key, open: false },
      body,
    ]);
    // The answers say nothing else, and none of them is a reason to ask about the rights again.
    expect(stage.checks).toBe(0);
    expect(text).toBe("Hostile");
    expect(await page.locator("#note").innerText()).toBe("");
    expect(await ended(page).isVisible()).toBe(false);
  }, 15_000);

  it("keeps the screen open through refused, slow and lost calls, and repeats one with its key", async () => {
    const refused = await one("ask", {
      answer: async () => Response.json({ status: "failed" }, { status: 502 }),
    });
    expect(await refused.report).toEqual({ status: "failed" });
    // Another tablet saved first: the screen is told, and nothing is sent again.
    const second = await one("ask", {
      answer: async () => Response.json({ status: "conflict" }, { status: 409 }),
    });
    expect(await second.report).toEqual({ status: "conflict" });
    expect(second.calls).toHaveLength(1);

    let turn = 0;
    const lost = await one("ask", {
      answer: async () =>
        ++turn < 3
          ? new Response("a proxy says no", { status: 502 })
          : Response.json({ status: "ok", output: {} }),
    });
    expect(await lost.report).toEqual({ status: "ok", output: {} });
    expect(lost.calls).toHaveLength(3);
    expect(new Set(lost.calls.map(({ key }) => key)).size).toBe(1);

    const slow = await one("two", {
      answer: async ({ input }) => {
        if (input.slow) await new Promise((resolve) => setTimeout(resolve, 600));
        return Response.json({ status: "ok" });
      },
    });
    expect(await slow.report).toEqual(["ok", "busy"]);
    for (const { page } of [refused, second, lost, slow])
      expect(await ended(page).isVisible()).toBe(false);
  }, 30_000);

  it("answers thirty calls a minute, and says when there are more", async () => {
    const { page, calls } = await one("many");
    const answers = (await inside(page).locator("#many").innerText()).split(" ");
    // The first call of the minute handed the script its attack.
    expect(answers).toEqual([...Array(29).fill("ok"), "limited", "limited", "limited"]);
    expect(calls).toHaveLength(29);
    expect(await ended(page).isVisible()).toBe(false);
  }, 20_000);

  /** The page of a screen for two, with what its script can do about the second contact. */
  async function two(options: Parameters<typeof attack>[1] = {}, name = "second") {
    await install(hostile(), 2);
    const opened = await one(name, options);
    const { page } = opened;
    await open(page);
    const picks: string[] = [];
    return {
      ...opened,
      window: page.locator("#choose"),
      other: page.locator("#other"),
      add: page.getByRole("button", { name: "Second contact", exact: true }),
      rows: page.locator("#people label"),
      press: (text: string) => page.getByRole("button", { name: text, exact: true }).click(),
      /** The script asks for the second contact, and writes down each answer. */
      picks,
      pick: async () =>
        void inside(page)
          .locator("body")
          .evaluate(async () => {
            const { pick } = window as unknown as { pick(): Promise<unknown> };
            return JSON.stringify(await pick());
          })
          .then((answer) => picks.push(answer))
          .catch(() => {}),
      run: (person: string) =>
        inside(page)
          .locator("body")
          .evaluate(
            async (_, who) =>
              (
                await (
                  window as unknown as { run(person: string): Promise<{ status: string }> }
                ).run(who)
              ).status,
            person,
          ),
      told: () =>
        inside(page)
          .locator("body")
          .evaluate(() => JSON.stringify((window as unknown as { told: unknown }).told)),
      nameless: async () => {
        const markup = await page.evaluate(() => document.documentElement.outerHTML);
        for (const part of [NAME, LINKED, UNLINKED].flatMap((name) => name.split(" ")))
          expect(markup).not.toContain(part);
      },
    };
  }
  /** The person shows the names and takes the linked contact. */
  async function seat({ window, rows, press }: Awaited<ReturnType<typeof two>>) {
    await press("Show names");
    await rows.filter({ hasText: LINKED }).click();
    await press("Use this contact");
    await window.waitFor({ state: "hidden" });
  }

  it("lets a person choose the second contact, and tells the frame only that it was chosen", async () => {
    const screen = await two();
    const { page, window, other, add, rows, press, picks, pick, run, told, nameless } = screen;
    // Before a choice, and with a third argument that is not in its closed form.
    expect(await screen.report).toEqual(["no_second", ...Array(5).fill("invalid")]);
    expect(screen.calls).toEqual([]);

    await pick();
    await window.waitFor();
    expect(await page.locator("iframe").isVisible()).toBe(false);
    expect(await window.innerText()).toMatch(/shows names of your contacts/);
    await nameless();
    await press("Show names");
    // The linked contact is there first, and nobody has chosen it.
    await expect
      .poll(() => rows.allInnerTexts(), PATIENT)
      .toEqual([expect.stringContaining(LINKED)]);
    expect(await page.locator("#people :checked").count()).toBe(0);
    await press("Use this contact");
    await page.getByText("Select a contact first.").waitFor();
    await page.getByRole("searchbox", { name: "Search contacts" }).fill("Nobody");
    await press("Search");
    await page.getByText("No contact found.").waitFor();
    await page.getByRole("searchbox").fill("Luca");
    await page.keyboard.press("Enter");
    await expect
      .poll(() => rows.allInnerTexts(), PATIENT)
      .toEqual([
        expect.stringMatching(/Luca Verdi[\s\S]*linked/),
        expect.stringContaining(UNLINKED),
      ]);
    // The first contact has its place already.
    await page.getByRole("searchbox").fill("Anna");
    await press("Search");
    await page.getByText("No contact found.").waitFor();
    await page.getByRole("searchbox").fill("Verdi");
    await press("Search");
    await rows.filter({ hasText: LINKED }).click();
    await press("Use this contact");
    await window.waitFor({ state: "hidden" });

    await expect.poll(() => picks, PATIENT).toEqual(['{"status":"chosen"}']);
    expect(await told()).toBe('[{"status":"chosen"}]');
    expect(await page.locator("iframe").isVisible()).toBe(true);
    expect(await other.innerText()).toBe("Second contact open");
    expect(await add.isVisible()).toBe(false);
    await nameless();
    // The same place again: no window, and nobody else.
    await pick();
    await expect.poll(() => picks.length, PATIENT).toBe(2);
    expect(picks[1]).toBe('{"status":"chosen"}');
    expect(await window.isVisible()).toBe(false);

    // Both names follow the one choice about the shared screen.
    await press("Show name");
    await expect.poll(() => other.innerText(), PATIENT).toBe(`and ${LINKED}`);
    expect(await page.locator("#who").innerText()).toBe(NAME);
    expect(await inside(page).locator("body").innerText()).not.toMatch(/Anna|Luca/);
    expect(await page.title()).toBe("Panel guide · Weft");
    await press("Shared screen");
    await nameless();

    expect([await run("second"), await run("first")]).toEqual(["ok", "ok"]);
    expect(screen.calls).toMatchObject([
      { contactId: secondId, screen: { otherId: contactId } },
      { contactId, screen: { otherId: secondId } },
    ]);
    expect(new Set(screen.calls.map(({ key }) => key)).size).toBe(2);

    // Closing and opening again is the only way to change it.
    await page.reload();
    await open(page);
    expect(await other.isVisible()).toBe(false);
    expect(await add.isVisible()).toBe(true);
  }, 30_000);

  it("lists contacts only to its own page, for a screen for two on a contact of this person", async () => {
    const ask = async (body: string, { origin = base, signedIn = true, at = path } = {}) => {
      const response = await fetch(`${base}${at}/second`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          ...(signedIn && { cookie: `weft.session_token=${cookie(token).value}` }),
        },
        body,
      });
      const text = await response.text();
      // Without a session the proxy answers, with a page.
      const answer = (signedIn ? JSON.parse(text) : {}) as { status?: string; people?: object[] };
      return [response.status, answer.status, answer.people?.length];
    };
    const question = async (more: object = {}) => {
      const page = await (await context.request.get(base + path)).text();
      const digest = /"packageDigest":"([0-9a-f]{64})"/.exec(page)?.[1];
      return JSON.stringify({ package: digest, search: "Luca", ...more });
    };
    await install(hostile());
    expect(await ask(await question())).toEqual([200, "missing", undefined]);
    await install(hostile(), 2);
    const body = await question();
    expect(await ask(body)).toEqual([200, "ok", 2]);
    expect(await ask(body, { origin: "https://elsewhere.example" })).toEqual([
      403,
      "session",
      undefined,
    ]);
    expect(await ask(body, { signedIn: false })).toEqual([403, undefined, undefined]);
    // The right on the first contact comes before any search.
    const other = path.replace(contactId, randomUUID());
    expect(await ask(body, { at: other })).toEqual([200, "permission_lost", undefined]);
    for (const wrong of [
      "",
      "{}",
      "[]",
      await question({ search: 1 }),
      await question({ more: 1 }),
    ])
      expect(await ask(wrong), wrong).toEqual([400, "missing", undefined]);
  }, 15_000);

  it("answers cancelled without a name, and does not let a script keep the window open", async () => {
    const { page, window, add, press, picks, pick, told, report } = await two();
    await report;
    for (let i = 0; i < 3; i++) {
      await pick();
      await window.waitFor();
      if (i) await press("Show names");
      await press("Cancel");
      await window.waitFor({ state: "hidden" });
    }
    await pick();
    await expect.poll(() => picks, PATIENT).toEqual(Array(4).fill('{"status":"cancelled"}'));
    expect(await window.isVisible()).toBe(false);
    // The person can still open it, and the frame hears nothing when it closes.
    await add.click();
    await window.waitFor();
    await press("Cancel");
    expect(await told()).toBe("[]");
    expect(picks).toHaveLength(4);
    expect(await ended(page).isVisible()).toBe(false);

    // A screen for one contact has no second place.
    await install(hostile());
    const alone = await one("second");
    await open(alone.page);
    expect(((await alone.report) as string[])[0]).toBe("no_second");
    expect(await alone.page.locator("#choose, #add, #other").count()).toBe(0);
    const asked = await inside(alone.page)
      .locator("body")
      .evaluate(() => (globalThis as unknown as { pick(): Promise<object> }).pick());
    expect(asked).toEqual({ status: "invalid" });
  }, 30_000);

  it("empties only the second place when the person loses that contact", async () => {
    let hold: Promise<void> | undefined;
    let arrived = () => {};
    const screen = await two({
      answer: async () => {
        arrived();
        await hold;
        return Response.json({ status: "ok", output: { millimetres: 7 } });
      },
    });
    const { page, window, other, add, press, picks, pick, run, told, nameless } = screen;
    await screen.report;
    await add.click();
    await seat(screen);
    await press("Show name");
    await expect.poll(() => other.innerText(), PATIENT).toBe(`and ${LINKED}`);
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    const left = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const late = run("second");
    await left;
    const move = (to: string | null) =>
      admin.query("update weft.contacts set merged_into = $2 where id = $1", [secondId, to]);
    try {
      await move(contactId);
      await again(page);
      await expect.poll(() => other.innerText(), PATIENT).toBe("Second contact closed");
      release();
      // What was on its way about that person does not arrive.
      expect(await late).toBe("permission_lost");
      expect(await told()).toBe('[{"status":"chosen"},{"status":"second_lost"}]');
      expect(await run("second")).toBe("no_second");
      expect(await run("first")).toBe("ok");
      expect(screen.calls.at(-1)?.screen).not.toHaveProperty("otherId");
      // The first contact stays, with its name, and nobody else can sit there.
      await expect.poll(() => page.locator("#who").innerText(), PATIENT).toBe(NAME);
      expect(await page.content()).not.toContain("Verdi");
      await pick();
      await expect.poll(() => picks, PATIENT).toEqual(['{"status":"cancelled"}']);
      expect(await window.isVisible()).toBe(false);
      expect(await add.isVisible()).toBe(false);
    } finally {
      await move(null);
      release();
    }
    await again(page);
    await press("Shared screen");
    expect(await other.innerText()).toBe("Second contact closed");
    await nameless();
    expect(await ended(page).isVisible()).toBe(false);
  }, 30_000);

  it("takes the names out of the window at a press on Shared screen, a return and a close", async () => {
    const screen = await two();
    const { page, window, rows, press, picks, pick, nameless, add } = screen;
    await screen.report;
    // With the name in the bar, nobody else is looking: the window shows its list at once.
    await press("Show name");
    await expect.poll(() => page.locator("#who").innerText(), PATIENT).toBe(NAME);
    await pick();
    await expect.poll(() => rows.count(), PATIENT).toBe(1);
    await press("Shared screen");
    await page.getByRole("button", { name: "Show names" }).waitFor();
    await nameless();
    await press("Show names");
    await expect.poll(() => rows.count(), PATIENT).toBe(1);
    const back = () => comeBack(page);
    await back();
    await nameless();

    // The same for a list that was still on its way.
    for (const leave of [back, () => press("Cancel")]) {
      let release = () => {};
      const lists: true[] = [];
      stage.list = () =>
        new Promise<void>((resolve) => {
          release = resolve;
          lists.push(true);
        });
      if (await window.isHidden()) await add.click();
      await press("Show names");
      await expect.poll(() => lists.length, PATIENT).toBe(1);
      await leave();
      release();
      await page.waitForTimeout(300);
      await nameless();
      stage.list = async () => {};
    }
    await expect.poll(() => picks, PATIENT).toEqual(['{"status":"cancelled"}']);
  }, 30_000);

  it("ends the screen when a script takes the keyboard from the window", async () => {
    const { page, press, report, calls } = await two({}, "steal");
    await report;
    // Without the window the script has the keyboard, so the test can see a theft.
    await page.locator("iframe").click();
    await inside(page).locator("input").focus();
    await page.keyboard.type("a");
    await expect.poll(() => calls.length, PATIENT).toBe(1);
    await inside(page)
      .locator("body")
      .evaluate(() => (globalThis as unknown as { steal(after: number): void }).steal(1_500));
    await press("Show names");
    await page.getByRole("searchbox").click();
    const text = "Luca Verdi, who lives behind the old mill at the end of the long road";
    await page.keyboard.type(text, { delay: 30 });
    if (engine === "firefox") {
      // Firefox gives the keyboard to no frame that is out of sight.
      expect(await page.getByRole("searchbox").inputValue()).toBe(text);
      expect(calls).toHaveLength(1);
      return;
    }
    expect(await reason(page)).toMatch(/broke a rule/);
    expect(await page.locator("#choose").count()).toBe(0);
    // The key of that very moment can be lost to it, and no other.
    expect(calls.length).toBeLessThanOrEqual(2);
  }, 20_000);

  it("runs the examples of the guide as they are written", async () => {
    const guide = (await readFile(GUIDE, "utf8")).split("\n## Plugin screens\n")[1] ?? "";
    const section = guide.split("\n## ")[0] ?? "";
    const examples = [...section.matchAll(/\n```js\n([\s\S]*?)\n```/g)].map(([, code]) => code);
    expect(examples).toHaveLength(7);
    const key = randomUUID();
    const again = `const again = document.createElement("button");
again.textContent = "Again";
again.addEventListener("click", async () => {
  result.textContent = "again " + (await proposeOnce("${key}", [${JSON.stringify(LINE)}])).status;
});
document.body.append(again);`;
    await install([...examples, again].join("\n"), 2, undefined, undefined, ["archive"]);
    const calls: Call[] = [];
    stage.answer = async (call) => {
      calls.push(call);
      return Response.json({ status: "ok", output: { millimetres: 1200 } });
    };
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", ({ message }) => errors.push(message));
    await page.goto(base + path);
    await inside(page).getByText("1200 mm").waitFor();
    expect(calls).toMatchObject([{ operation: OPERATION, input: { width: 60, pieces: 2 } }]);
    const [second] = await Promise.all([
      context.waitForEvent("page"),
      page.getByRole("button", { name: "Second display" }).click(),
    ]);
    const wall = second.frameLocator("iframe").locator("body");
    await wall.getByText("2 × 60 cm").waitFor();
    expect(await wall.locator("p").count()).toBe(1);
    await second.close();
    await inside(page).getByRole("button", { name: "Propose" }).click();
    // The right form of the lines. In this test the server has no page for them.
    await inside(page).getByText("unavailable").waitFor();
    await inside(page).getByRole("button", { name: "Again" }).click();
    await inside(page).getByText("again unavailable").waitFor();
    expect(stage.proposed.at(-1)).toMatchObject({ key, open: false, lines: [LINE] });
    await inside(page).getByRole("button", { name: "Ask for consent" }).click();
    await page.getByText("Possiamo conservare le note del rilievo?").waitFor();
    await page.locator("#consent-close").click();
    await inside(page).getByText("opened").waitFor();
    // The person chooses the second contact, and the script asks about that one.
    await inside(page).getByRole("button", { name: "Second contact" }).click();
    await page.getByRole("button", { name: "Show names" }).click();
    await page.locator("#people label").filter({ hasText: LINKED }).click();
    await page.getByRole("button", { name: "Use this contact" }).click();
    await inside(page).getByText("Second: 1200 mm").waitFor();
    expect(calls[1]).toMatchObject({ contactId: secondId, screen: { otherId: contactId } });
    await inside(page).getByRole("button", { name: "Close" }).click();
    expect(await reason(page)).toMatch(/has closed/);
    expect(errors).toEqual([]);
  }, 30_000);

  it("ends every call: with an answer, for a value that cannot be sent, and after the time", async () => {
    await install(`
const loop = {};
loop.loop = loop;
const write = (name) => ({ status }) => {
  document.body.append(Object.assign(document.createElement("p"), { textContent: name + " " + status }));
};
const inputs = { number: { n: 1n }, loop, long: "x".repeat(70_000), silent: {} };
for (const name of Object.keys(inputs)) weft.call("${OPERATION}", inputs[name]).then(write(name));`);
    stage.answer = () => new Promise(() => {});
    const lines = async (page: Page) => (await inside(page).locator("p").allInnerTexts()).sort();
    const soon = ["long invalid", "loop invalid", "number invalid"];
    // First Weft's page gives up. Then one that never says so: the frame ends the call itself.
    for (const quiet of [false, true]) {
      const page = await context.newPage();
      await page.clock.install();
      if (quiet)
        await page.addInitScript(() => {
          if (window !== top) return;
          const send = MessagePort.prototype.postMessage;
          MessagePort.prototype.postMessage = function (text: unknown) {
            if (!String(text).includes('"lost"')) send.call(this, text);
          };
        });
      await page.goto(base + path);
      await expect.poll(() => lines(page)).toEqual(soon);
      // The clock of the page runs ahead of the server: let each check of the rights end.
      for (let i = 0; i < 3; i++) {
        const checked = page.waitForResponse(/\/check$/);
        await pass(page, 32);
        await (await checked).finished();
      }
      await pass(page, 14);
      expect(await lines(page)).toEqual(soon);
      await pass(page, 17);
      if (quiet) expect(await lines(page)).toEqual(soon);
      await pass(page, 5);
      await expect.poll(() => lines(page)).toEqual([...soon, "silent lost"]);
      await page.close();
    }
  }, 40_000);

  it("sends nothing of a call that is over when the port comes late", async () => {
    const calls: unknown[] = [];
    stage.answer = async ({ input }) => {
      calls.push(input);
      return Response.json({ status: "ok" });
    };
    const page = await context.newPage();
    await page.clock.install();
    // The port is given only when the test says so, and Weft's page does not lose its patience.
    await page.addInitScript(() => {
      if (window !== top) return;
      window.setInterval = (() => 0) as unknown as typeof setInterval;
      Object.defineProperty(HTMLIFrameElement.prototype, "onload", {
        set(give) {
          if (give) Object.assign(window, { give: () => give.call(this) });
        },
      });
    });
    const lines = async () => (await inside(page).locator("p").allInnerTexts()).sort();
    const late = async (script: string, over: string[], seconds = 0) => {
      calls.length = 0;
      await install(`
const call = (name, more) => weft.call("${OPERATION}", { name, ...more }).then(({ status }) => {
  document.body.append(Object.assign(document.createElement("p"), { textContent: name + " " + status }));
});
${script}`);
      await page.goto(base + path);
      await page.waitForFunction(() => "give" in window);
      await page.clock.runFor(seconds * 1_000);
      await expect.poll(lines).toEqual(over);
      await page.evaluate(() => (window as unknown as { give(): void }).give());
      // The screen has opened, or it has asked to close.
      await page.waitForFunction(
        () => document.getElementById("cover")?.hidden || !document.getElementById("ended")?.hidden,
      );
      await page.waitForTimeout(200);
    };

    // The last call still waits, so the test sees that the queue leaves with the port.
    await late(
      `call("time"); call("number", { n: 1n }); setTimeout(call, 125_000, "fresh");`,
      ["number invalid", "time lost"],
      131,
    );
    await expect.poll(lines).toEqual(["fresh ok", "number invalid", "time lost"]);
    expect(calls).toEqual([{ name: "fresh" }]);

    await late(`call("before"); weft.close(); call("after");`, ["after lost", "before lost"]);
    expect(await reason(page)).toMatch(/has closed/);
    expect(calls).toEqual([]);

    await late(`call("gone"); dispatchEvent(new Event("pagehide"));`, ["gone lost"]);
    expect(await ended(page).isVisible()).toBe(false);
    expect(calls).toEqual([]);
  }, 30_000);
});

/** Says what it got, in the order in which it got it. */
const LISTENER = `
const seen = [];
weft.opened.then((facts) => seen.push(["opened", facts.colorScheme, facts.theme]));
weft.onTheme((theme) => seen.push(["theme", theme.mode, theme]));
const sample = (font) => {
  const line = document.createElement("span");
  line.style.cssText = "position:absolute;white-space:nowrap;font:40px " + font;
  line.textContent = "Quanto è largo? 1234567890";
  document.body.append(line);
  return line;
};
const lines = [sample("var(--weft-font)"), sample("system-ui, sans-serif")];
window.report = () => ({
  seen,
  frozen: seen.every(([, , theme]) => Object.isFrozen(theme) && Object.isFrozen(theme.colors)),
  widths: lines.map((line) => line.offsetWidth),
});`;
const BODY = "body{margin:0;color:var(--weft-text-primary);background:var(--weft-bg-surface)}";
interface Report {
  seen: [string, "light" | "dark", PluginTheme][];
  frozen: boolean;
  widths: [number, number];
}

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])(
  "look of a screen in %s",
  (engine) => {
    let browser: Browser;
    beforeAll(async () => {
      browser = await ENGINES[engine].launch();
      await install(LISTENER, undefined, BODY);
    }, 60_000);
    afterEach(() => paint(DEFAULT_THEME));
    afterAll(() => browser?.close(), 30_000);

    async function visit(
      use: (page: Page, frame: Locator) => Promise<void>,
      set: BrowserContextOptions = {},
    ) {
      const context = await browser.newContext({ locale: "it-IT", ...set });
      try {
        await context.addCookies([cookie(await openFullSession(db, seller))]);
        const page = await context.newPage();
        await page.goto(base + path);
        await page.waitForFunction(() => document.getElementById("cover")?.hidden);
        await use(page, page.frameLocator("#stage iframe").locator("body"));
      } finally {
        await context.close();
      }
    }
    const report = (frame: Locator) =>
      frame.evaluate(() => (window as unknown as { report(): Report }).report());

    it("is the one of the company, in the mode of the person and not of the device", async () => {
      for (const [mode, device, used] of [
        ["dark", "light", "dark"],
        ["light", "dark", "light"],
        ["system", "dark", "dark"],
        ["system", "light", "light"],
      ] as const) {
        await paint(PRESETS.warm, mode);
        const theme = pluginTheme(PRESETS.warm, used);
        await visit(
          async (page, frame) => {
            const { seen, frozen } = await report(frame);
            expect(seen.slice(0, 2), `${mode} ${device}`).toEqual(
              expect.arrayContaining([
                ["opened", used, theme],
                ["theme", used, theme],
              ]),
            );
            expect(frozen).toBe(true);
            const inside = await worn(frame);
            expect(inside.vars).toEqual({
              ...Object.fromEntries(
                Object.entries(theme.colors).map(([name, value]) => [`--weft-${name}`, value]),
              ),
              "--weft-radius": "10px",
              "--weft-font": expect.stringMatching(/^"weft·company", ?system-ui, ?sans-serif$/),
              "--weft-text-scale": "1.12",
            });
            expect(inside.color).toBe(rgb(theme.colors["text-primary"]));
            // The bar of Weft has the same look.
            const bar = await worn(page.locator("header"));
            expect(bar.background).toBe(rgb(theme.colors["bg-chrome"]));
            expect(bar.scheme).toBe(used);
            // 14 px, larger by the text size of the company.
            expect(Number.parseFloat(bar.size)).toBeCloseTo(15.68, 1);
            // A person who follows the device sees the change at once, and nobody else does.
            const other = device === "dark" ? "light" : "dark";
            await page.emulateMedia({ colorScheme: other });
            const next = mode === "system" ? other : used;
            await expect
              .poll(async () => (await worn(frame)).color, PATIENT)
              .toBe(rgb(pluginTheme(PRESETS.warm, next).colors["text-primary"]));
            expect((await worn(page.locator("header"))).scheme).toBe(next);
          },
          { colorScheme: device },
        );
      }
    }, 40_000);

    it("writes in the font of the company without a request from the frame", async () => {
      await paint(PRESETS.warm);
      await visit(async (page, frame) => {
        const asked: string[] = [];
        page.on("request", (request) => {
          if (request.frame() !== page.mainFrame()) asked.push(request.url());
        });
        await expect
          .poll(async () => (await worn(frame)).faces, PATIENT)
          .toEqual(["weft·company loaded"]);
        const { widths, seen } = await report(frame);
        expect(Math.abs(widths[0] - widths[1])).toBeGreaterThan(4);
        // The listener hears of the font, because the text has another width now.
        expect(seen.filter(([kind]) => kind === "theme").length).toBeGreaterThan(1);
        expect((await worn(page.locator("header"))).faces).toEqual(["weft·bar loaded"]);
        expect((await worn(page.locator("header"))).family).toMatch(/^"?weft·bar"?, ?system-ui/);
        expect(stage.fonts).toEqual(["nunito"]);

        // Another font takes the place of the first, and the same one is not asked for again.
        await paint(PRESETS.sober);
        await follow(page);
        await expect.poll(async () => (await report(frame)).widths[0], PATIENT).not.toBe(widths[0]);
        expect((await worn(frame)).faces).toEqual(["weft·company loaded"]);
        const { checks } = stage;
        await follow(page);
        await expect.poll(() => stage.checks, PATIENT).toBeGreaterThan(checks);
        expect(stage.fonts).toEqual(["nunito", "ibm-plex-sans"]);
        expect(asked).toEqual([]);
      });
    }, 30_000);

    it("changes while the screen is open, and stays when the answer has no theme", async () => {
      await visit(async (page, frame) => {
        const before = await worn(frame);
        expect(before.color).toBe(rgb(pluginTheme(DEFAULT_THEME, "light").colors["text-primary"]));
        const teal = { ...DEFAULT_THEME, accent: "#0F766E", size: "large", radius: 14 } as const;
        await paint(teal, "dark");
        await follow(page);
        const theme = pluginTheme(teal, "dark");
        await expect
          .poll(async () => (await worn(frame)).color, PATIENT)
          .toBe(rgb(theme.colors["text-primary"]));
        expect((await report(frame)).seen.at(-1)).toEqual(["theme", "dark", theme]);
        const bar = async () => (await worn(page.locator("header"))).background;
        expect(await bar()).toBe(rgb(theme.colors["bg-chrome"]));

        // The rights are good and the theme cannot be read: nothing changes.
        const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
        // The inner function, which the app holds no right on: Weft refuses each new connection of
        // a role with a right that no migration grants.
        await admin.query("alter function weft.appearance_for_base() rename to appearance_away");
        try {
          const checks = stage.checks;
          await follow(page);
          await expect.poll(() => stage.checks, PATIENT).toBeGreaterThan(checks);
          await page.waitForTimeout(300);
          expect(await page.locator("#ended").isHidden()).toBe(true);
          expect(await bar()).toBe(rgb(theme.colors["bg-chrome"]));
          expect((await report(frame)).seen.at(-1)).toEqual(["theme", "dark", theme]);
          // A page that opens now has the look of Weft.
          await visit(async (_page, other) => {
            expect((await report(other)).seen[0]?.[2]).toEqual(pluginTheme(DEFAULT_THEME, "light"));
          });
          expect(quiet).toHaveBeenCalled();
        } finally {
          await admin.query("alter function weft.appearance_away() rename to appearance_for_base");
          quiet.mockRestore();
        }
      });
    }, 30_000);

    it("opens without the font when it does not come, and asks for it again", async () => {
      stage.font = false;
      await visit(async (page, frame) => {
        await expect.poll(() => stage.fonts, PATIENT).toEqual(["inter"]);
        expect((await worn(frame)).faces).toEqual([]);
        stage.font = true;
        await follow(page);
        await expect
          .poll(async () => (await worn(frame)).faces, PATIENT)
          .toEqual(["weft·company loaded"]);
        expect(stage.fonts).toEqual(["inter", "inter"]);
      });
    }, 20_000);

    it("leaves a screen from before as it was", async () => {
      // It knows only `colorScheme`, and has colours, a font and sizes of its own.
      await install(
        "weft.opened.then(({ locale, colorScheme }) => { document.body.className = colorScheme; document.body.textContent = locale; });",
        undefined,
        "body{margin:0;color:#24211c;background:#fbf8f2;font:20px/1.4 serif}body.dark{color:#f3eee4;background:#1d1b18}",
      );
      try {
        await paint(PRESETS.warm, "dark");
        await visit(async (page, frame) => {
          await expect.poll(() => stage.fonts, PATIENT).toEqual(["nunito"]);
          await expect.poll(() => frame.innerText()).toBe("it");
          await page.waitForTimeout(200);
          expect(await worn(frame)).toMatchObject({
            color: "rgb(243, 238, 228)",
            background: "rgb(29, 27, 24)",
            size: "20px",
            family: "serif",
            scheme: "normal",
          });
        });
      } finally {
        await install(LISTENER, undefined, BODY);
      }
    }, 20_000);
  },
);

const KEY = "0b5c1e6a-7a3d-4c1e-9f2b-6d8e4a1c3b57";
/** Draws what it gets as text. The tests speak to its `weft` from outside. */
const PUBLISHER = `
const box = document.createElement("p");
document.body.append(box);
window.drawn = [];
// Asked before the view is known: in the second window it has an answer and does not leave.
window.early = Promise.all([weft.call("${OPERATION}", { width: 60, pieces: 1 }), weft.askSecond(), weft.propose([{}]), weft.propose([{}], { key: "${KEY}" }), weft.show({ model: "oak", width: 1 }), weft.askConsent("suggestions")]);
weft.opened.then((facts) => { window.facts = facts; });
weft.onScene((scene) => {
  drawn.push(scene);
  box.textContent = scene.model + " " + scene.width;
});
weft.onSecond(({ status }) => { window.second = status; });`;
const SCENE = {
  type: "object",
  additionalProperties: false,
  required: ["model", "width"],
  properties: {
    model: { type: "string", maxLength: 10, enum: ["oak", "pine"] },
    width: { type: "integer", minimum: 0, maximum: 500 },
    marks: {
      type: "array",
      maxItems: 4096,
      items: { type: "integer", minimum: 0, maximum: 1e15 },
    },
  },
};
type Shown = { model?: unknown; width?: unknown; marks?: number[] } | null;
interface Weft {
  show(scene: unknown): Promise<{ status: string }>;
  askConsent(purpose: unknown, options?: unknown): Promise<{ status: string }>;
  askSecond(): Promise<{ status: string }>;
  propose(lines: unknown): Promise<{ status: string }>;
  close(): void;
}

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])("second window in %s", (engine) => {
  let browser: Browser;
  let context: BrowserContext;
  let token: string;
  let page: Page;

  beforeAll(async () => {
    browser = await ENGINES[engine].launch();
    await install(PUBLISHER, 2, "body{margin:0;font:5vw sans-serif}", SCENE);
  }, 60_000);
  afterAll(() => browser?.close(), 30_000);
  beforeEach(async () => {
    stage.answer = async () => Response.json({ status: "ok", output: { millimetres: 7 } });
    context = await browser.newContext({ locale: "en-GB" });
    context.setDefaultTimeout(8_000);
    token = await openFullSession(db, seller);
    await context.addCookies([cookie(token)]);
    page = await context.newPage();
    return () => context.close();
  });

  const body = (at: Page) => at.locator("iframe").contentFrame().locator("body");
  const visit = async (at = path) => {
    await page.goto(base + at);
    await page.waitForFunction(() => document.getElementById("cover")?.hidden);
    await body(page).locator("p").waitFor({ state: "attached" });
  };
  const button = () => page.getByRole("button", { name: "Second display" });
  async function television() {
    const [second] = await Promise.all([context.waitForEvent("page"), button().click()]);
    await second.setViewportSize({ width: 1920, height: 1080 });
    return second;
  }
  /** What the publisher's script in the first window shows, and the answer that it gets. */
  const show = (scene: Shown) =>
    body(page).evaluate(
      async (_, value) => (await (window as unknown as { weft: Weft }).weft.show(value)).status,
      scene,
    );
  const sees = (second: Page, text: string) =>
    expect
      .poll(
        async () =>
          (await second.locator("iframe").count()) &&
          (await second.locator("#cover").isHidden()) &&
          (await body(second)
            .locator("p")
            .innerText({ timeout: 500 })
            .catch(() => "")),
        { timeout: 8_000 },
      )
      .toBe(text);
  /** No picture is left: not covered, but gone. A new frame may wait, and it is blank. */
  const blank = async (second: Page, timeout = 8_000) => {
    await second.getByText("The picture appears here").waitFor({ timeout });
    if (await second.locator("iframe").count())
      expect(
        await body(second)
          .evaluate(() => (window as unknown as { drawn?: unknown[] }).drawn ?? [])
          .catch(() => []),
      ).toEqual([]);
  };
  const hide = (hidden: boolean) =>
    page.evaluate((value) => {
      Object.defineProperty(document, "hidden", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  const gone = (second: Page) =>
    second.isClosed() ? Promise.resolve() : second.waitForEvent("close", { timeout: 8_000 });

  it("shows the present scene on a television, and knows nothing about the contact", async () => {
    // Every word between the pages of Weft and their frames, kept where it leaves.
    await context.addInitScript(() => {
      const sent: string[] = [];
      Object.assign(window, { sent });
      const { postMessage } = MessagePort.prototype;
      MessagePort.prototype.postMessage = function (...given: unknown[]) {
        sent.push(JSON.stringify(given[0]) ?? "");
        return Reflect.apply(postMessage, this, given);
      };
    });
    await paint({ ...PRESETS.warm, size: "large" }, "dark");
    try {
      await visit();
      await page.getByRole("button", { name: "Show name", exact: true }).click();
      await page.getByText(NAME).waitFor();
      // Shown before there is a window: the window gets it when it opens.
      expect(await show({ model: "oak", width: 120 })).toBe("ok");
      const second = await television();
      await sees(second, "oak 120");
      expect(await show({ model: "pine", width: 80 })).toBe("ok");
      await sees(second, "pine 80");

      const { pathname } = new URL(second.url());
      expect(pathname).toBe(`/plugins/${PLUGIN}/screens/guide/scene`);
      expect(await second.title()).toBe("Panel guide · Weft");
      expect(await second.locator("header").innerText()).toBe("Full screen");
      const kept = await second.evaluate(() => ({
        page: document.documentElement.outerHTML,
        referrer: document.referrer,
        storage: JSON.stringify(sessionStorage),
        sent: (window as unknown as { sent: string[] }).sent,
        opener: window.opener,
      }));
      expect(kept.opener).toBeNull();
      const given = await page.evaluate(() =>
        (window as unknown as { sent: string[] }).sent.filter((text) => /"paused"/.test(text)),
      );
      expect(given.length).toBeGreaterThan(1);
      for (const secret of [...NAME.split(" "), contactId, company, seller])
        expect(JSON.stringify([kept, given, second.url()])).not.toContain(secret);
      const inner = await body(second).evaluate(async () => {
        const { facts, early } = window as unknown as {
          facts: { view: string; theme: PluginTheme; proposalKeys?: boolean };
          early: Promise<{ status: string }[]>;
        };
        return {
          facts,
          early: (await early).map(({ status }) => status),
          opener: top?.opener ?? null,
        };
      });
      // The script of the publisher finds no way to the first window, and nothing to ask.
      expect(inner.opener).toBeNull();
      expect(inner.early).toEqual(Array(6).fill("invalid"));
      // A proposal in the right form leaves the first window, and never this one: not even with a key.
      const offers = (at: Page) =>
        body(at).evaluate(
          async (_, [line, key]) => {
            const { weft, facts } = window as unknown as {
              weft: { propose(...given: unknown[]): Promise<{ status: string }> };
              facts: { proposalKeys?: boolean };
            };
            const plain = await weft.propose([line]);
            const keyed = await weft.propose([line], { key, open: true });
            return [facts.proposalKeys, plain.status, keyed.status];
          },
          [LINE, KEY] as const,
        );
      expect(await offers(second)).toEqual([undefined, "invalid", "invalid"]);
      expect(stage.proposed).toEqual([]);
      expect(await offers(page)).toEqual([true, "unavailable", "unavailable"]);
      expect(stage.proposed).toHaveLength(2);
      expect(inner.facts).toMatchObject({
        view: "scene",
        theme: pluginTheme({ ...PRESETS.warm, size: "large" }, "dark"),
      });
      expect((await worn(second.locator("main"))).scheme).toBe("dark");

      // The window follows a new theme too, and a second press only brings it to the front.
      await paint(DEFAULT_THEME, "light");
      await follow(page);
      const colors = pluginTheme(DEFAULT_THEME, "light").colors;
      await expect
        .poll(async () => (await worn(second.locator("header"))).background, PATIENT)
        .toBe(rgb(colors["bg-chrome"]));
      await expect
        .poll(async () => (await worn(body(second))).vars["--weft-bg-surface"], PATIENT)
        .toBe(colors["bg-surface"]);
      await button().click();
      await page.waitForTimeout(300);
      expect(context.pages()).toHaveLength(2);
    } finally {
      await paint(DEFAULT_THEME);
    }
  }, 40_000);

  it("sends a slider about three times a second, and always its last value", async () => {
    await visit();
    const second = await television();
    const answers = await body(page).evaluate(async () => {
      const { weft } = window as unknown as { weft: Weft };
      const all: Promise<{ status: string }>[] = [];
      // For twelve seconds, longer than the ten in which Weft counts the messages.
      for (let width = 0; width < 300; width++) {
        all.push(weft.show({ model: "oak", width }));
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return (await Promise.all(all)).map(({ status }) => status);
    });
    expect(new Set(answers)).toEqual(new Set(["ok", "replaced"]));
    expect(answers.at(-1)).toBe("ok");
    expect(answers.filter((status) => status === "ok").length).toBeGreaterThan(10);
    await sees(second, "oak 299");
    expect(await page.locator("#ended").isHidden()).toBe(true);
  }, 40_000);

  it("takes only the closed form of the card, and empties the window for anything else", async () => {
    await visit();
    const second = await television();
    const wrong: unknown[] = [
      { model: NAME, width: 1 },
      { model: "oak", width: 501 },
      { model: "oak", width: 1.5 },
      { model: "oak" },
      { model: "oak", width: 1, name: "Anna" },
      { model: "oak", width: 1, marks: ["1"] },
      // In the form of the card and longer than 64 KiB.
      { model: "oak", width: 1, marks: Array(4096).fill(1e15) },
      [],
      "oak",
    ];
    for (const scene of wrong) {
      expect(await show({ model: "oak", width: 10 })).toBe("ok");
      await sees(second, "oak 10");
      expect(await show(scene as Shown), JSON.stringify(scene).slice(0, 60)).toBe("invalid");
      await blank(second);
    }
    expect(await show({ model: "pine", width: 10, marks: Array(4000).fill(1e9) })).toBe("ok");
    await sees(second, "pine 10");
    // Nothing is also a scene.
    expect(await show(null)).toBe("ok");
    await blank(second);
    // The script speaks past `weft`: the page checks for itself.
    const answers = await page.evaluate(`(() => {
      const answers = [];
      port.postMessage = (text) => answers.push(JSON.parse(text));
      showScene({ id: 1, lost: false, scene: { model: "Anna", width: 1 } });
      showScene({ id: 2, lost: true, scene: { model: "oak", width: 1 } });
      delete port.postMessage;
      return answers;
    })()`);
    expect(answers).toEqual([
      { type: "answer", id: 1, answer: { status: "invalid" } },
      { type: "answer", id: 2, answer: { status: "replaced" } },
    ]);
    await blank(second);
  }, 60_000);

  it("empties and closes with the screen, whatever ended it", async () => {
    const ways: Record<string, () => Promise<unknown>> = {
      "the script closes it": () =>
        body(page).evaluate(() => (window as unknown as { weft: Weft }).weft.close()),
      "the person leaves": async () => {
        await page.getByRole("link", { name: "Leave" }).first().click();
        await page.locator("#contact").waitFor();
      },
      "the page is loaded again": () => page.reload(),
      "the tab is closed": () => page.close(),
      "the session ends": async () => {
        await admin.query("delete from weft_auth.sessions where token = $1", [token]);
        await follow(page);
      },
      "the plugin is switched off": async () => {
        await changePlugin(business, company, owner, "disable", PLUGIN, { store: folder, trust });
        await follow(page);
      },
    };
    for (const [way, end] of Object.entries(ways)) {
      // A tab of its own for each: this test is not about opening a screen again.
      page = await context.newPage();
      try {
        await visit();
        expect(await show({ model: "oak", width: 10 })).toBe("ok");
        const second = await television();
        await sees(second, "oak 10");
        await Promise.all([gone(second), end()]);
      } catch (error) {
        throw new Error(way, { cause: error });
      } finally {
        if (way === "the session ends") {
          token = await openFullSession(db, seller);
          await context.addCookies([cookie(token)]);
        }
        if (way === "the plugin is switched off")
          await changePlugin(business, company, owner, "enable", PLUGIN, { store: folder, trust });
      }
    }
  }, 80_000);

  it("takes the picture away when the first window is silent, and brings it back", async () => {
    await visit();
    expect(await show({ model: "oak", width: 10 })).toBe("ok");
    const second = await television();
    await sees(second, "oak 10");
    // A text runs beside the script of the page and reaches its variables.
    const speaks = (speak: boolean) =>
      page.evaluate(
        speak
          ? "link.onmessage = window.kept; 0"
          : "window.kept = link.onmessage; link.onmessage = null; 0",
      );
    await speaks(false);
    await expect.poll(() => second.locator("iframe").count(), { timeout: 8_000 }).toBe(0);
    await blank(second);
    await speaks(true);
    await sees(second, "oak 10");

    // Longer silence ends the window. Its clock says that thirty seconds have passed.
    await speaks(false);
    await Promise.all([gone(second), second.evaluate("heardAt -= 30_000").catch(() => {})]);
    // The button opens another one.
    const other = await television();
    await sees(other, "oak 10");
  }, 60_000);

  it("pauses while nobody sees the first window or its rights are not confirmed", async () => {
    await visit();
    expect(await show({ model: "oak", width: 10 })).toBe("ok");
    const second = await television();
    await sees(second, "oak 10");
    const paused = async () => {
      await second.getByText("Paused", { exact: true }).waitFor();
      expect(await second.locator("iframe").evaluate((f) => f.style.visibility)).toBe("hidden");
    };
    await hide(true);
    await paused();
    // What the script shows meanwhile waits, and leaves after a good check.
    expect(await show({ model: "pine", width: 20 })).toBe("ok");
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    stage.check = () => held;
    await hide(false);
    await second.waitForTimeout(2_500);
    await paused();
    expect(await body(second).locator("p").textContent()).toBe("oak 10");
    release();
    stage.check = async () => {};
    await sees(second, "pine 20");

    // Without the network the picture stays, as the screen does, and follows it.
    stage.offline = true;
    await follow(page);
    await page.getByText("Connection lost").waitFor();
    expect(await show({ model: "oak", width: 30 })).toBe("ok");
    await sees(second, "oak 30");
    stage.offline = false;
  }, 60_000);

  it("empties when the second contact is lost, and takes no older scene after it", async () => {
    await visit();
    await page.getByRole("button", { name: "Second contact" }).click();
    await page.getByRole("button", { name: "Show names" }).click();
    await page.locator("#people label").filter({ hasText: LINKED }).click();
    const second = await television();
    expect(await second.content()).not.toContain("Verdi");
    await page.getByRole("button", { name: "Use this contact" }).click();
    await page.getByText("Second contact open").waitFor();
    expect(await show({ model: "oak", width: 40 })).toBe("ok");
    await sees(second, "oak 40");
    const move = (to: string | null) =>
      admin.query("update weft.contacts set merged_into = $2 where id = $1", [secondId, to]);
    try {
      await move(contactId);
      await follow(page);
      await page.getByText("Second contact closed").waitFor();
      await blank(second);
      // On its way when the contact was lost: it was made for two people.
      await page.evaluate(`showScene({ id: 9, lost: false, scene: { model: "oak", width: 40 } })`);
      await second.waitForTimeout(1_500);
      await blank(second);
      expect(await show({ model: "pine", width: 5 })).toBe("ok");
      await sees(second, "pine 5");
    } finally {
      await move(null);
    }
  }, 60_000);

  it("shows nothing after a reload or by its address, and one answer to all others", async () => {
    await visit();
    expect(await show({ model: "oak", width: 10 })).toBe("ok");
    const second = await television();
    await sees(second, "oak 10");
    const address = second.url();
    await second.reload();
    await second.getByText("Open it again from the screen").waitFor();
    expect(await second.locator("iframe").count()).toBe(0);
    const other = await television();
    await sees(other, "oak 10");
    const alone = await context.newPage();
    expect((await alone.goto(address))?.status()).toBe(200);
    await alone.getByText("Open it again from the screen").waitFor();
    expect(await alone.locator("iframe").count()).toBe(0);
    const refused = [
      address.replace("guide", "other"),
      address.replace(PLUGIN, "com.example.absent"),
      address.replace(/package=.*/, `package=${"0".repeat(64)}`),
      address.replace(/\?.*/, ""),
    ];
    const pages = new Set<string>();
    for (const url of refused) {
      expect((await alone.goto(url))?.status(), url).toBe(404);
      pages.add((await alone.content()).replaceAll(/nonce="[^"]*"/g, ""));
    }
    expect(pages.size).toBe(1);
    expect([...pages][0]).toContain("Open it again from the screen");
  }, 40_000);

  it("ends for any message but its three, and leaves the first window as it is", async () => {
    await visit();
    for (const text of [
      '{"type":"call","id":1,"operation":"workshop.estimate@1","input":{},"person":"first"}',
      '{"type":"show","id":1,"scene":null,"lost":false}',
      '{"type":"askSecond","id":1}',
      `{"type":"propose","id":1,"lines":[${JSON.stringify(LINE)}]}`,
      `{"type":"proposeKey","id":1,"lines":[${JSON.stringify(LINE)}],"options":{"key":"${KEY}"}}`,
      '{"type":"pong","more":1}',
      '{"type":"close"}',
      "[]",
    ]) {
      expect(await show({ model: "oak", width: 10 })).toBe("ok");
      const second = await television();
      await sees(second, "oak 10");
      // The guard writes its answer to the next ping with this function.
      await Promise.all([
        gone(second),
        body(second)
          .evaluate((_, value) => {
            JSON.stringify = () => value;
          }, text)
          .catch(() => {}),
      ]);
    }
    expect(stage.proposed).toEqual([]);
    expect(await page.locator("#ended").isHidden()).toBe(true);
    expect(await show({ model: "oak", width: 11 })).toBe("ok");
    // A frame cannot pass for the second window.
    await page.evaluate("link = undefined; sceneWindow = window; 0");
    await body(page).evaluate(() =>
      parent.postMessage("weft.scene", "*", [new MessageChannel().port2]),
    );
    await page.waitForTimeout(300);
    const linked = await page.evaluate("String(link)");
    expect(linked).toBe("undefined");
  }, 60_000);

  it("fills the display without the bar, and says when the browser opens no window", async () => {
    await visit();
    expect(await show({ model: "oak", width: 10 })).toBe("ok");
    const second = await television();
    await sees(second, "oak 10");
    if (engine === "webkit")
      // Without a display this WebKit ends when a page fills it, so only the request is seen.
      await second.evaluate(() => {
        document.documentElement.requestFullscreen = async () => {
          document.title = "asked";
        };
      });
    await second.getByRole("button", { name: "Full screen" }).click();
    if (engine === "webkit") await expect.poll(() => second.title(), PATIENT).toBe("asked");
    else {
      await expect.poll(() => second.locator("header").isVisible(), PATIENT).toBe(false);
      expect(await body(second).locator("p").innerText()).toBe("oak 10");
      // The frame has no such right.
      expect(await body(second).evaluate(() => document.fullscreenEnabled)).toBe(false);
      await second.evaluate(() => document.exitFullscreen());
      await expect.poll(() => second.locator("header").isVisible(), PATIENT).toBe(true);
    }
    await second.close();
    await page.evaluate(() => {
      window.open = () => null;
    });
    await button().click();
    await page.getByText("The browser did not open the window.").waitFor();
    expect(await page.locator("#ended").isHidden()).toBe(true);
  }, 30_000);
});

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])(
  "consent question in %s",
  (engine) => {
    const QUESTION = "Possiamo usare le tue preferenze per consigliarti i corsi?";
    let browser: Browser;
    let context: BrowserContext;
    let token: string;
    let page: Page;

    beforeAll(async () => {
      browser = await ENGINES[engine].launch();
      await install("window.ready = weft.opened;", 2, "body{margin:0}", null, ["suggestions"]);
    }, 60_000);
    afterAll(() => browser?.close(), 30_000);
    beforeEach(async () => {
      secrets.length = 0;
      context = await browser.newContext({
        locale: "en-GB",
        viewport: { width: 1024, height: 768 },
      });
      context.setDefaultTimeout(15_000);
      context.setDefaultNavigationTimeout(15_000);
      token = await openFullSession(db, seller);
      await context.addCookies([cookie(token)]);
      page = await context.newPage();
      return async () => {
        await context.close();
        for (const table of ["requests", "refusals", "receipts", "declarations"])
          await admin.query(`delete from weft.consent_${table}`);
        await admin.query(
          "delete from weft.plugin_company_records where resource in ('workshop.proof','workshop.state')",
        );
      };
    });

    /** The rights, the question and the relatives are three requests, one after the other. */
    const SLOWLY = { timeout: 15_000 };
    const visit = async () => {
      await page.goto(base + path);
      await page.waitForFunction(() => document.getElementById("cover")?.hidden);
    };
    const body = () => page.locator("iframe").contentFrame().locator("body");
    const card = () => page.locator("#consent");
    const press = (name: string) => page.getByRole("button", { name, exact: true }).click();
    /** What the script of the publisher gets from one function of `weft`. */
    const weft = (name: keyof Weft, ...given: unknown[]) =>
      body().evaluate(
        async (_, [name, given]) => {
          const { weft } = window as unknown as {
            weft: Record<string, (...given: unknown[]) => Promise<{ status: string }>>;
          };
          return (await weft[name as string]?.(...(given as unknown[])))?.status;
        },
        [name, given] as const,
      );
    const requests = async () =>
      (
        await admin.query<{ subject: string; role: string; channel: string }>(
          "select subject, role, channel from weft.consent_requests",
        )
      ).rows;
    const code = async () => {
      await page.locator("#consent-code").waitFor();
      return page.locator("#consent-code path").getAttribute("d");
    };
    const ended = () => page.locator("#ended").isVisible();
    /** The person answers on their own phone: only the code has the secret. */
    const answers = async (choice: "yes" | "no") =>
      expect(
        await answerConsent(business, company, secrets.at(-1) ?? "", { choice }),
      ).not.toBeNull();
    async function seat() {
      await press("Second contact");
      await press("Show names");
      await page.locator("#people label").filter({ hasText: LINKED }).click();
      await press("Use this contact");
      await page.getByText("Second contact open").waitFor();
    }

    it("opens Weft's card with a code for the phone, and says so before it knows anything", async () => {
      await visit();
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      stage.consent = () => held;
      expect(await weft("askConsent", "suggestions")).toBe("opened");
      await card().getByText("Opening the question…").waitFor();
      // One card at a time, and nothing takes the page away under it.
      expect(await weft("askConsent", "suggestions")).toBe("unavailable");
      expect(await weft("askSecond")).toBe("cancelled");
      const lines = [
        { kind: "workshop.shelf", data: { model: "oak", width: 60, parts: [{ finish: "raw" }] } },
      ];
      expect(await weft("propose", lines)).toBe("busy");
      expect(await weft("propose", lines, { key: KEY })).toBe("busy");
      release();
      await card().getByText(QUESTION).waitFor();
      expect(await card().innerText()).toMatch(/For the open contact/);
      // The frame is out of sight, and the card is above the whole place where it was.
      expect(await page.locator("iframe").evaluate((f) => f.style.visibility)).toBe("hidden");
      expect(await card().boundingBox()).toEqual(await page.locator("main").boundingBox());
      // Nobody chose who answers, so nothing was made.
      await press("Show QR code");
      expect(await requests()).toEqual([]);
      await page.getByLabel("Who answers").selectOption("self");
      await press("Show QR code");
      const first = await code();
      expect(first).toBe(qrPath(`${base}/consent#${secrets[0]}`).path);
      expect(await requests()).toEqual([{ subject: contactId, role: "self", channel: "qr" }]);
      // A return covers the code and leaves it there.
      await page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForFunction(() => document.getElementById("cover")?.hidden);
      expect(await code()).toBe(first);
      // A new code takes the place of the one before: one request, not two.
      await press("Make a new code");
      await page.getByLabel("Who answers").selectOption("self");
      await press("Show QR code");
      expect(await code()).toBe(qrPath(`${base}/consent#${secrets[1]}`).path);
      expect(await requests()).toHaveLength(1);
      expect(await body().evaluate(() => document.documentElement.textContent)).not.toMatch(
        /Possiamo|consent#/,
      );
      await press("Close");
      await card().waitFor({ state: "hidden" });
      expect(await page.locator("iframe").isVisible()).toBe(true);
      expect(await requests()).toHaveLength(1);
      expect(await page.evaluate(() => document.getElementById("consent")?.innerHTML)).not.toMatch(
        /Possiamo| d="M/,
      );
      // The session of the staff is still the same.
      await follow(page);
      expect(await ended()).toBe(false);
    }, 60_000);

    it("shows the same card for a yes and for a no, and never which one", async () => {
      const seen: string[] = [];
      for (const choice of ["yes", "no"] as const) {
        await visit();
        expect(await weft("askConsent", "suggestions")).toBe("opened");
        if (choice === "no") {
          // The yes of before. Changing it is one more press.
          await press("Change the answer");
        }
        await page.getByLabel("Who answers").selectOption("self");
        await press("Show QR code");
        await code();
        await answers(choice);
        await press("Close");
        await card().waitFor({ state: "hidden" });
        expect(await weft("askConsent", "suggestions")).toBe("opened");
        await card().getByText("This person has already answered.").waitFor();
        expect(await page.locator("#consent-form").isVisible()).toBe(false);
        seen.push(await card().evaluate((element) => element.outerHTML));
      }
      expect(seen[0]).toBe(seen[1]);
      expect(seen[0]).not.toMatch(/consenso|refus|rifiut|\byes\b|\bno\b/i);
    }, 60_000);

    it("closes when the question arrives between pressing and releasing Close", async () => {
      await visit();
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      stage.consent = () => held;
      try {
        expect(await weft("askConsent", "suggestions")).toBe("opened");
        await card().getByRole("button", { name: "Close", exact: true }).hover();
        await page.mouse.down();
      } finally {
        release();
      }
      await card().getByText(QUESTION).waitFor();
      await page.mouse.up();
      await card().waitFor({ state: "hidden" });
    }, 60_000);

    it("closes three times and then stays closed, until the screen opens again", async () => {
      await install("window.ready = weft.opened;", undefined, "body{margin:0}", null, [
        "suggestions",
      ]);
      try {
        await visit();
        for (let i = 0; i < 3; i++) {
          expect(await weft("askConsent", "suggestions")).toBe("opened");
          await press("Close");
          await card().waitFor({ state: "hidden" });
        }
        expect(await weft("askConsent", "suggestions")).toBe("unavailable");
        expect(await card().isVisible()).toBe(false);
        await visit();
        expect(await weft("askConsent", "suggestions")).toBe("opened");
        // The script goes away, and the card stays until the person closes it.
        await weft("close");
        await card().getByText(QUESTION).waitFor();
        await page.waitForTimeout(300);
        expect(await ended()).toBe(false);
        await press("Close");
        await page.getByText("The screen has closed.").or(page.locator("#ended")).first().waitFor();
        // Without the connection there is no card.
        await visit();
        stage.offline = true;
        await follow(page);
        await page.getByText("Connection lost").waitFor();
        expect(await weft("askConsent", "suggestions")).toBe("unavailable");
        stage.offline = false;
      } finally {
        await install("window.ready = weft.opened;", 2, "body{margin:0}", null, ["suggestions"]);
      }
    }, 60_000);

    it("asks the second contact too, and only for a question that the card names", async () => {
      await visit();
      for (const [purpose, options] of [
        ["other"],
        ["toString"],
        [7],
        ["suggestions", "second"],
        ["suggestions", { person: "third" }],
        ["suggestions", null],
      ])
        expect(await weft("askConsent", purpose, options === undefined ? undefined : options)).toBe(
          "invalid",
        );
      expect(await weft("askConsent", "suggestions", { person: "second" })).toBe("no_second");
      await seat();
      expect(await weft("askConsent", "suggestions", { person: "second" })).toBe("opened");
      await card().getByText("For the second contact").waitFor();
      await page.getByLabel("Who answers").selectOption("self");
      await press("Show QR code");
      await code();
      expect(await requests()).toEqual([{ subject: secondId, role: "self", channel: "qr" }]);
      // The card belongs to the person: it goes when the second place becomes empty.
      try {
        await admin.query("update weft.contacts set merged_into = $2 where id = $1", [
          secondId,
          contactId,
        ]);
        await follow(page);
        await page.getByText("Second contact closed").waitFor();
        await card().waitFor({ state: "hidden" });
        expect(await ended()).toBe(false);
      } finally {
        await admin.query("update weft.contacts set merged_into = null where id = $1", [secondId]);
      }
    }, 60_000);

    it("names a relative only for a minor, and forgets the name at the next press", async () => {
      await visit();
      expect(await weft("askConsent", "suggestions")).toBe("opened");
      const markup = () => page.evaluate(() => document.documentElement.outerHTML);
      await page.getByLabel("Who answers").selectOption("self");
      expect(await markup()).not.toContain("Verdi");
      // This person may not send the question to a guardian.
      expect(await page.locator("#consent-role [value=guardian]").isDisabled()).toBe(true);
      await page.getByLabel("Who answers").selectOption("parent");
      const relative = page.getByLabel("Verified relative");
      await expect.poll(() => relative.locator("option").allInnerTexts(), SLOWLY).toContain(LINKED);
      await press("Show name");
      await press("Shared screen");
      await card().getByText(QUESTION).waitFor();
      expect(await markup()).not.toContain("Verdi");
      await page.getByLabel("Who answers").selectOption("parent");
      await expect.poll(() => relative.locator("option").allInnerTexts(), SLOWLY).toContain(LINKED);
      await relative.selectOption({ label: LINKED });
      // An adult has no parent who answers.
      await page.getByLabel("Date of birth of the minor").fill("1980-01-01");
      await press("Show QR code");
      await card().getByText("Weft could not make the code.").waitFor();
      expect(await requests()).toEqual([]);
      await page.getByLabel("Who answers").selectOption("parent");
      await expect.poll(() => relative.locator("option").allInnerTexts(), SLOWLY).toContain(LINKED);
      await relative.selectOption({ label: LINKED });
      const year = new Date().getFullYear() - 10;
      await page.getByLabel("Date of birth of the minor").fill(`${year}-01-01`);
      await press("Show QR code");
      await code();
      expect(await requests()).toMatchObject([{ subject: contactId, role: "parent" }]);
      expect(await markup()).not.toContain("Verdi");
    }, 60_000);

    it("waits for its turn, and an answer that comes late stays out of the page", async () => {
      await visit();
      await press("Second contact");
      expect(await weft("askConsent", "suggestions")).toBe("unavailable");
      await press("Cancel");
      // The answer to a proposal can open another page.
      let release = () => {};
      const hold = () =>
        new Promise<void>((resolve) => {
          release = resolve;
        });
      let held = hold();
      await page.route("**/propose", async (route) => {
        await held;
        await route.fulfill({ json: { status: "refused", text: "Not today" } });
      });
      const proposal = weft("propose", [
        { kind: "workshop.shelf", data: { model: "oak", width: 60, parts: [{ finish: "raw" }] } },
      ]);
      await page.waitForRequest("**/propose");
      expect(await weft("askConsent", "suggestions")).toBe("unavailable");
      release();
      expect(await proposal).toBe("refused");
      held = hold();
      stage.consent = () => held;
      const answered = page.waitForResponse("**/consent");
      expect(await weft("askConsent", "suggestions")).toBe("opened");
      await press("Close");
      release();
      await (await answered).finished();
      await page.waitForTimeout(300);
      expect(await page.locator("#consent").evaluate((element) => element.innerHTML)).not.toContain(
        QUESTION,
      );
      expect(await card().isVisible()).toBe(false);
    }, 60_000);

    it("ends when the script takes the keyboard from a date of birth, and not before", async () => {
      await visit();
      const steal = () =>
        body().evaluate((element) => {
          element.tabIndex = 0;
          window.focus();
          element.focus();
        });
      expect(await weft("askConsent", "suggestions")).toBe("opened");
      await card().getByText(QUESTION).waitFor();
      await steal();
      await page.waitForTimeout(1_200);
      expect(await ended()).toBe(false);
      await page.getByLabel("Who answers").selectOption("parent");
      await page.getByLabel("Date of birth of the minor").focus();
      await steal().catch(() => {});
      const taken = await page.evaluate(() => document.activeElement?.tagName === "IFRAME");
      await page.waitForTimeout(1_200);
      // Firefox leaves the keyboard where it is.
      expect(await ended()).toBe(engine !== "firefox" || taken);
    }, 60_000);

    it("answers only its own page, for a question of this screen that this person may ask", async () => {
      const digest = /"packageDigest":"([0-9a-f]{64})"/.exec(
        await (await context.request.get(base + path)).text(),
      )?.[1];
      const good = { package: digest, purpose: "suggestions", person: "first" };
      const ask = async (body: object, { origin = base, at = path } = {}) => {
        const response = await fetch(`${base}${at}/consent`, {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/json",
            cookie: `weft.session_token=${cookie(token).value}`,
          },
          body: JSON.stringify(body),
        });
        return [response.status, await response.json()];
      };
      const issue = { role: "self", review: false };
      expect(await ask(good)).toEqual([
        200,
        { status: "ok", question: QUESTION, guardian: false, answered: false },
      ]);
      expect(await ask({ ...good, purpose: "other" })).toEqual([200, { status: "missing" }]);
      expect(await ask({ ...good, person: "second", second: contactId })).toEqual([
        200,
        { status: "missing" },
      ]);
      expect(await ask({ ...good, package: "0".repeat(64) })).toEqual([
        200,
        { status: "plugin_updated" },
      ]);
      expect(await ask(good, { origin: "https://elsewhere.example" })).toEqual([
        403,
        { status: "session" },
      ]);
      expect(await ask(good, { at: path.replace(contactId, randomUUID()) })).toEqual([
        200,
        { status: "permission_lost" },
      ]);
      for (const wrong of [
        {},
        { ...good, more: 1 },
        { ...good, person: "third" },
        { ...good, person: "second" },
        { ...good, family: false },
        { ...good, issue: { ...issue, channel: "tablet" } },
        { ...good, issue: { role: "self" } },
        { ...good, issue: { role: "parent", review: false } },
        { ...good, issue: { ...issue, birth: "2020-01-01" } },
      ])
        expect(await ask(wrong), JSON.stringify(wrong)).toEqual([400, { status: "missing" }]);
      // The person cannot say that a question was open when it had an answer.
      expect(await ask({ ...good, issue: { ...issue, review: true } })).toEqual([
        200,
        { status: "ok" },
      ]);
      expect(await requests()).toEqual([]);
      expect((await ask({ ...good, issue }))[1]).toHaveProperty("code");
      expect(await requests()).toHaveLength(1);
      // Someone who only reads the contact opens the screen, and asks nothing. With the notes this
      // person even sees the question on the page of the contact, and still may not open it.
      const [before] = await readRoles(business, company, owner).then((roles) =>
        roles.filter(({ readyKey }) => readyKey === "sales"),
      );
      const reader = await createCustomRole(business, company, owner, {
        name: `Reader ${randomUUID()}`,
        required: false,
        bundles: [
          { resource: "contact", operation: "read", scope: "site", fields: ["name", "notes"] },
        ],
      });
      await setPersonRoles(business, company, owner, seller, [reader]);
      try {
        token = await openFullSession(db, seller);
        for (const more of [{}, { family: true }, { issue }])
          expect(await ask({ ...good, ...more })).toEqual([200, { status: "ok" }]);
        expect(await requests()).toHaveLength(1);
      } finally {
        await setPersonRoles(business, company, owner, seller, [before?.id ?? ""]);
      }
    }, 90_000);
  },
);

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])("sample screen in %s", (engine) => {
  it("cuts no text when the company changes to the largest size and the widest font", async () => {
    await install(undefined, 2);
    const browser = await ENGINES[engine].launch();
    try {
      const context = await browser.newContext({ locale: "it-IT" });
      await context.addCookies([cookie(await openFullSession(db, seller))]);
      const page = await context.newPage();
      const body = page.frameLocator("#stage iframe").locator("body");
      const sizes = [
        [1180, 820],
        [1024, 768],
        [820, 1180],
        [360, 740],
      ] as const;
      stage.answer = async () =>
        Response.json({ status: "ok", output: { millimetres: 12000, previous: 11500 } });
      await page.setViewportSize({ width: 1180, height: 820 });
      await page.goto(base + path);
      await body.getByRole("button", { name: "Calcola la lunghezza" }).click();
      await body.getByText("Lunghezza da tagliare: 12000 mm").waitFor();
      const line = body.getByText("Lunghezza da tagliare: 12000 mm");
      const letters = () =>
        line.evaluate((text) => Number.parseFloat(getComputedStyle(text).fontSize));
      const small = await letters();
      for (const [font, size, scale] of [
        ["inter", "normal", 1],
        ["inter", "large", 1.12],
        ["nunito", "large", 1.12],
        ["ibm-plex-sans", "large", 1.12],
        ["geist", "large", 1.12],
      ] as const) {
        await paint({ ...DEFAULT_THEME, font, size });
        await follow(page);
        await expect.poll(() => stage.fonts.at(-1), PATIENT).toBe(font);
        await expect
          .poll(
            () =>
              body.evaluate(() =>
                Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
              ),
            PATIENT,
          )
          .toBeCloseTo(16 * scale, 1);
        // The font has reached the frame when its text has stopped moving.
        await page.waitForTimeout(200);
        for (const [width, height] of sizes) {
          await page.setViewportSize({ width, height });
          expect(await cut(body), `${font} ${size} ${width}`).toEqual([]);
          const bar = await page.locator("header").evaluate((header) => ({
            wide: document.documentElement.scrollWidth,
            cut: [...header.querySelectorAll<HTMLElement>("*")]
              .filter((item) => item.scrollWidth > item.offsetWidth)
              .map((item) => item.textContent),
            row:
              header.querySelector("#name")?.getBoundingClientRect().top ===
              header.querySelector("a")?.getBoundingClientRect().top,
          }));
          // At the normal size a wide bar keeps one row, and shortens names for it.
          if (scale === 1) bar.cut = [];
          expect(bar, `${font} ${size} ${width}`).toEqual({ wide: width, cut: [], row: true });
        }
        await page.setViewportSize({ width: 1180, height: 820 });
      }
      // The text did grow: a screen that ignores the size would pass all of the above.
      expect(await letters()).toBeCloseTo(small * 1.12, 1);
      expect(await line.isVisible()).toBe(true);
    } finally {
      await browser.close();
      await paint(DEFAULT_THEME);
    }
  }, 60_000);

  it("guides a person through a choice, by touch, and shows the answer", async () => {
    // With a second place, so the bar has all it can hold.
    await install(undefined, 2);
    const browser = await ENGINES[engine].launch();
    try {
      const context = await browser.newContext({
        locale: "it-IT",
        viewport: { width: 820, height: 1180 },
        hasTouch: true,
        colorScheme: "dark",
      });
      await context.addCookies([cookie(await openFullSession(db, seller))]);
      const calls: Call[] = [];
      stage.answer = async (call) => {
        calls.push(call);
        return Response.json({ status: "ok", output: { millimetres: 1840, previous: 1200 } });
      };
      const page = await context.newPage();
      await page.goto(base + path);
      const frame = page.frameLocator("#stage iframe");
      await frame.getByRole("heading", { name: "Quanto è largo ogni pannello?" }).waitFor();
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("title");
      await frame.getByRole("button", { name: "Più" }).tap();
      expect(await frame.locator("rect").count()).toBe(3);
      await frame.getByRole("button", { name: "Calcola la lunghezza" }).tap();
      await frame.getByText("Lunghezza da tagliare: 1840 mm L'ultima volta era 1200 mm.").waitFor();
      expect(calls).toMatchObject([{ contactId, input: { width: 60, pieces: 3 } }]);

      // The television shows the same picture, and people read its words from far away.
      const [second] = await Promise.all([
        context.waitForEvent("page"),
        page.getByRole("button", { name: "Secondo schermo" }).tap(),
      ]);
      const wall = second.frameLocator("iframe").locator("body");
      await wall.getByText("3 pannelli, 60 centimetri ciascuno").waitFor();
      await frame.getByRole("button", { name: "Più" }).tap();
      await wall.getByText("4 pannelli, 60 centimetri ciascuno").waitFor();
      await frame.getByRole("button", { name: "Meno" }).tap();
      await wall.getByText("3 pannelli, 60 centimetri ciascuno").waitFor();
      expect(await wall.locator("rect").count()).toBe(3);
      expect(await wall.locator("button, input").count()).toBe(0);
      for (const [width, height] of [
        [1920, 1080],
        [1280, 720],
        [390, 844],
      ] as const) {
        await second.setViewportSize({ width, height });
        expect(await cut(wall), `${width}`).toEqual([]);
        const words = wall.locator(".words");
        const box = await words.boundingBox();
        expect((box?.y ?? height) + (box?.height ?? 0), `${width}`).toBeLessThanOrEqual(height);
      }
      await page.setViewportSize({ width: 820, height: 1180 });
      await second.close();

      // A repeated write has no answer of its own: the screen asks what is saved now.
      stage.answer = async (call) => {
        calls.push(call);
        return Response.json(
          call.operation === "workshop.latest@1"
            ? { status: "ok", output: { millimetres: 1850 } }
            : { status: "already_saved" },
        );
      };
      await frame.getByRole("button", { name: "Calcola la lunghezza" }).tap();
      await frame.getByText("Lunghezza da tagliare: 1850 mm", { exact: true }).waitFor();
      expect(calls.slice(2)).toEqual([
        { contactId, operation: "workshop.latest@1", input: {}, screen: calls[0]?.screen },
      ]);

      // Upright, on its side and on a small phone: no sideways scroll, and the bar stays low.
      for (const [width, height, most] of [
        [820, 1180, 100],
        [1180, 820, 60],
        [1024, 768, 60],
        [360, 740, 190],
      ] as const) {
        await page.setViewportSize({ width, height });
        // The font of the system is wider on some computers, by about this much for each letter.
        for (const spacing of ["", "0.7px"]) {
          const seen = await page.evaluate((letters) => {
            document.body.style.letterSpacing = letters;
            const header = document.querySelector("header") as HTMLElement;
            const whole = [
              ...header.querySelectorAll<HTMLElement>("strong,span:not([id]),button,a"),
            ];
            return {
              height: header.offsetHeight,
              wide: document.documentElement.scrollWidth,
              cut: whole
                .filter((item) => item.scrollWidth > item.offsetWidth)
                .map((item) => item.textContent),
            };
          }, spacing);
          expect(seen.height, `${width} ${spacing}`).toBeLessThanOrEqual(most);
          expect(seen.wide, `${width} ${spacing}`).toBeLessThanOrEqual(width);
          expect(seen.cut, `${width} ${spacing}`).toEqual([]);
        }
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});
