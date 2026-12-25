// SPDX-License-Identifier: AGPL-3.0-only
// The page of a personal document, in Chromium, Firefox and WebKit. The proxy and the route are
// the app's own, behind a small HTTP server, with a real database and real signed packages. The
// first document is what the program of the sample plugin answers. The second has a style that
// tries to cover the bar of Weft, a font, a clip and links.
//
// The page keeps the document in a closed shadow root. The tests open it, so that they can look
// inside: nothing else of the page changes.
import { spawnSync } from "node:child_process";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Browser,
  type BrowserContextOptions,
  chromium,
  firefox,
  type Page,
  webkit,
} from "@playwright/test";
import {
  answerConsent,
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  createSite,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueConsent,
  issueInstallCode,
  JOBS_ROLE,
  type PersonActor,
  parsePrivateTrustConfig,
  personalDocumentCounts,
  pluginTheme,
  RUNTIME_ROLE,
  readRoles,
  runInteractiveOperation,
  setPersonRoles,
  setPersonSites,
  VENDITE_ID,
  withCompany,
} from "@weft/core";
import * as gate from "@weft/core/plugin-barrier";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { type CompanyTheme, DEFAULT_THEME, PRESETS } from "@weft/theme";
import { NextRequest } from "next/server";
import type pg from "pg";
import qrcode from "qrcode-generator";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withDocument, workshopFiles } from "../../../../examples/workshop/package";
import * as supervisor from "../../../../packages/core/src/plugin-runner/supervisor.ts";
import { GET as fontRoute } from "../../app/appearance/font/route";
import { GET, POST } from "../../app/contacts/[id]/documents/[document]/route";
import { GET as linkGET, POST as linkPOST } from "../../app/document/route";
import { companyFont } from "../../lib/company-font";
import { closeBusinessPool, closePluginHostPool, closeRuntimePool } from "../../lib/database";
import { config, proxy } from "../../proxy";
import * as look from "./look";
import { follow, rgb, worn } from "./look";

const ENGINES = { chromium, firefox, webkit } as const;
const WORKSHOP = join(import.meta.dirname, "../../../../examples/workshop");
const FONT = join(import.meta.dirname, "../../app/fonts/jetbrains-mono-latin-wght-normal.woff2");
const PLUGIN = "com.example.workshop";
const NAME = "Anna Bianchi";
const SECRET = randomUUID() + randomUUID();
const company = randomUUID();
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trustJson = encodePrivateTrustConfig({
  reviewerActive: reviewer.publicKey,
  publishers: { bottega: [publisher.publicKey] },
});
const trust = parsePrivateTrustConfig(trustJson);

/** A style that tries to reach the bar, by its elements and by its place. */
const RUDE_STYLE = `
* { position: relative; z-index: 100; }
a, header, p, * { color: #ff0000; background: #ffff00; letter-spacing: 9px; }
header { display: none; }
article { font-family: "Plan Mono", serif; }
.over { position: absolute; top: -400px; left: -50px; width: 3000px; height: 900px; background: #00ff00; }
.far { margin-top: 1500px; }
svg { width: 200px; }
.share { width: var(--share); height: 10px; background: #0000ff; }
:focus-visible { outline: 0 solid; }
`;
const RUDE_TREE = {
  lang: "it",
  clips: { half: [["rect", { x: 0, y: 0, width: 5, height: 10 }]] },
  body: [
    ["div", { class: "over" }],
    ["header", "Torna al contatto"],
    [
      "article",
      ["h1", "Foglio <b>uno</b>"],
      ["p", ["a", { href: "#fine" }, "Vai alla fine"]],
      ["p", ["span", { class: "mono" }, "iiiiiiiiii"]],
      ["div", { class: "share", vars: { share: "25%" } }],
      [
        "svg",
        { viewBox: [0, 0, 10, 10], "aria-label": "Mezzo quadrato" },
        ["rect", { class: "half", width: 10, height: 10, clip: "half" }],
      ],
      ["h2", { id: "fine", class: "far" }, "Fine"],
      ["p", ["a", { href: "tel:+390000000" }, "Chiama"]],
    ],
  ],
};

let db: TestDatabase;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let owner: PersonActor;
let seller: PersonActor;
let site: string;
let folder: string;
let server: Server;
let base: string;
let version = 0;
/** What the plugin answers to the next operation. */
let result: unknown;
/** What stands between the browser and the route, reset before each test. */
const stage = {
  offline: false,
  /** Runs before the route reads a request of the script, with its operation. */
  before: async (_op: string): Promise<Response | undefined> => undefined,
  /** Runs when the route has answered and the browser does not know yet. */
  after: async (_op: string) => {},
  asked: [] as string[],
  /** The fonts of the company that the page asked for. */
  fonts: [] as (string | null)[],
};

const options = () => ({ store: folder, trust, font: companyFont });
const actor = async (id: string): Promise<PersonActor> => ({
  kind: "user",
  id,
  credential: { kind: "web", session: await openFullSession(db, id) },
});

async function handle(request: NextRequest): Promise<Response> {
  // Which requests pass the proxy is the choice of the app, as Next.js reads it.
  const guarded = config.matcher.some((each) =>
    new RegExp(`^${each}$`).test(request.nextUrl.pathname),
  );
  if (!guarded && request.nextUrl.pathname === "/document") {
    if (request.method === "GET") return linkGET(request);
    stage.asked.push(/"op":"(\w+)"/.exec(await request.clone().text())?.[1] ?? "");
    return linkPOST(request);
  }
  const refused = await proxy(request);
  if (refused) return refused;
  const { pathname, searchParams } = request.nextUrl;
  if (pathname === "/appearance/font") {
    stage.fonts.push(searchParams.get("key"));
    return fontRoute(request);
  }
  const [, room, id = "", kind, document = ""] = pathname.split("/");
  if (room === "contacts" && kind === undefined)
    return new Response(`<!doctype html><title>Contact</title><p id="contact">${NAME}`, {
      headers: { "content-type": "text/html" },
    });
  if (room === "contacts" && kind === "documents") {
    const context = { params: Promise.resolve({ id, document }) };
    if (request.method === "GET") return GET(request, context);
    const op = /"op":"(\w+)"/.exec(await request.clone().text())?.[1] ?? "";
    stage.asked.push(op);
    const instead = await stage.before(op);
    if (instead) return instead;
    const answer = await POST(request, context);
    await stage.after(op);
    return answer;
  }
  return new Response("nothing here", { status: 404 });
}

async function serve(incoming: IncomingMessage, outgoing: ServerResponse) {
  if (stage.offline) return void incoming.socket.destroy();
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const headers = new Headers({ "x-weft-peer": "127.0.0.1" });
    for (const [name, value] of Object.entries(incoming.headers))
      if (typeof value === "string") headers.set(name, value);
    const response = await handle(
      new NextRequest(base + incoming.url, {
        method: incoming.method ?? "GET",
        headers,
        ...(chunks.length > 0 && { body: Buffer.concat(chunks) }),
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    outgoing.destroy();
  }
}

const cookie = async (person: PersonActor) => {
  const { session } = (await actor(person.id)).credential as { session: string };
  return encodeURIComponent(
    `${session}.${createHmac("sha256", SECRET).update(session).digest("base64")}`,
  );
};

/** Installs the next version of the sample plugin, as it is or with the rude style and a font. */
async function install(rude: boolean) {
  const files = withDocument(workshopFiles(WORKSHOP), WORKSHOP);
  const card = JSON.parse(files["manifest.json"]);
  card.version = `1.${version++}.0`;
  const font = { family: "Plan Mono", weight: 400, style: "normal", file: "./documents/a.woff2" };
  if (rude) card.personalDocuments[0].fonts = [font];
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files: {
        ...files,
        "manifest.json": JSON.stringify(card),
        ...(rude && {
          "documents/plan.css": RUDE_STYLE,
          "documents/a.woff2": await readFile(FONT),
        }),
      },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!preview.ok) throw new Error(preview.answer);
  const digest = preview.preview.consentDigest;
  const { answer } = await installPrivatePlugin(business, company, owner, raw, digest, options());
  expect(answer).toMatch(/^(installed|upgraded|restored)$/);
}

async function consent(subject: string, choice: "yes" | "no") {
  const { rows } = await admin.query("select id from weft.plugins where plugin_id=$1", [PLUGIN]);
  const issued = await issueConsent(business, company, seller, {
    subject,
    plugin: rows[0].id,
    purpose: "archive",
    channel: "link",
    role: "self",
    review: choice === "no",
  });
  if (!issued || !("token" in issued)) throw new Error("No consent link");
  if (!(await answerConsent(business, company, issued.token, { choice })))
    throw new Error("No consent answer");
}

/** The look that the owner chose, and the mode that Giulia chose. */
const paint = async (theme: CompanyTheme, mode: "light" | "dark" | "system" = "system") =>
  look.paint(business, company, owner, await actor(seller.id), theme, mode);

/** What the program of the sample plugin answers, on the wire that the runner gives it. */
function sample(lang: "en" | "it") {
  const input = { operation: "workshop.plan@1", values: { lang, width: 60, pieces: 4 } };
  const { stdout } = spawnSync(process.execPath, [join(WORKSHOP, "plugin.mjs")], {
    input: `${JSON.stringify({ token: "t", input })}\n`,
    encoding: "utf8",
  });
  return JSON.parse(stdout).result;
}

/** One contact who agreed, with one document. */
async function make(tree: unknown) {
  const contact = await createContact(business, company, seller, {
    kind: "person",
    name: NAME,
    siteId: site,
    source: "walk_in",
  });
  await consent(contact, "yes");
  result = tree;
  const answer = await runInteractiveOperation(
    business,
    jobs,
    company,
    seller,
    {
      pluginId: PLUGIN,
      contactId: contact,
      operation: "workshop.plan@1",
      input: { lang: "en", width: 60, pieces: 4 },
      key: randomUUID(),
      signal: new AbortController().signal,
    },
    options(),
  );
  if (answer.status !== "ok") throw new Error(JSON.stringify(answer));
  return { contact, path: `/contacts/${contact}/documents/${answer.output.document}` };
}
const prints = async (contact: string) =>
  (
    await admin.query(
      "select from weft.audit_facts where action_id='core.plugin.document.printed' and target_id=$1",
      [contact],
    )
  ).rowCount;

beforeAll(async () => {
  db = await createTestDatabase();
  const runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  jobs = db.pool(JOBS_ROLE);
  admin = await db.connect("admin");
  const hash = async () => "hash-of-the-fixture-password";
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const giulia = { name: "Giulia", email: "giulia@example.test" };
  seller = await actor(await createPerson(business, company, owner, giulia, hash));
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role) throw new Error("Missing ready Sales role");
  await setPersonRoles(business, company, owner, seller.id, [role.id]);
  site = await createSite(business, company, owner, "Bottega");
  for (const { id } of [owner, seller]) await setPersonSites(business, company, owner, id, [site]);

  server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  folder = await mkdtemp(join(tmpdir(), "weft-documents-"));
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
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  // The host side of a supervisor, with the answer of the test in the place of the container.
  vi.spyOn(supervisor, "startTargetSupervisor").mockImplementation(async () => ({
    async run(work) {
      const signal = work.signal ?? new AbortController().signal;
      if (!(await work.current(signal))) return "context_denied";
      await work.start(() => {}, signal);
      work.result?.(result);
      return "complete";
    },
    async close() {},
  }));
  for (const id of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(business, company, owner, id);
}, 120_000);

afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await db?.drop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(stage, {
    offline: false,
    before: async () => undefined,
    after: async () => {},
    asked: [],
    fonts: [],
  });
});

// These limits only end a test that hangs. A slow machine must not decide a result.
vi.setConfig({ testTimeout: 60_000 });

/** Longer than all that the page waits by itself before it says something. */
const until = <T>(look: () => T) => expect.poll(look, { timeout: 15_000 });

type Seen = { requests: string[]; errors: string[] };
/** The root of the document and the prints that the page asked for. */
type Marked = Window & { root?: ShadowRoot; printed: number };

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])("document page in %s", (engine) => {
  let browser: Browser;
  let plain: Awaited<ReturnType<typeof make>>;
  let rude: Awaited<ReturnType<typeof make>>;
  beforeAll(async () => {
    await install(false);
    plain = await make(sample("en"));
    await install(true);
    rude = await make(RUDE_TREE);
    browser = await ENGINES[engine].launch();
  }, 90_000);
  afterAll(async () => browser?.close());

  /** Runs one test in a new page of Giulia, who works in Italian, and gives what the page asked. */
  async function visit(
    path: string,
    use: (page: Page, seen: Seen) => Promise<void>,
    set: BrowserContextOptions = {},
    clock = false,
    guest = false,
  ) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 }, ...set });
    try {
      const session = { name: "weft.session_token", value: await cookie(seller) };
      // The person of the document has no account: a browser that knows nothing of Weft.
      if (!guest)
        await context.addCookies(
          [session, { name: "weft_locale", value: "it" }].map((each) => ({ ...each, url: base })),
        );
      await context.addInitScript(() => {
        const mine = window as unknown as Marked;
        const attach = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function (init) {
          mine.root = attach.call(this, { ...init, mode: "open" });
          return mine.root;
        };
        mine.printed = 0;
        window.print = () => {
          dispatchEvent(new Event("beforeprint"));
          mine.printed++;
          dispatchEvent(new Event("afterprint"));
        };
      });
      const page = await context.newPage();
      const seen: Seen = { requests: [], errors: [] };
      page.on("request", (request) => seen.requests.push(`${request.method()} ${request.url()}`));
      page.on("console", (line) => {
        // Firefox asks for the icon of the site by itself, and says that the policy stops it.
        if (line.type() === "error" && !line.text().includes("/favicon.ico"))
          seen.errors.push(line.text());
      });
      page.on("pageerror", (error) => seen.errors.push(String(error)));
      if (clock) await page.clock.install();
      await page.goto(base + path);
      await use(page, seen);
    } finally {
      await context.close();
    }
  }
  const printed = (page: Page) => page.evaluate(() => (window as unknown as Marked).printed);
  const status = (page: Page) => page.locator("#status");
  const print = (page: Page) => page.locator("#print");
  /** The document is not on the page any more, and neither are its fonts: the bar has its own. */
  const empty = (page: Page) =>
    page.evaluate(
      () =>
        (window as unknown as Marked).root?.childNodes.length === 0 &&
        [...document.fonts].every(({ family }) => family === "weft\u00b7bar"),
    );
  const GONE = /^Questo documento non è disponibile/;
  const FAILED = /^Weft non è riuscito ad aprire il documento/;
  const NOT_PRINTED = /non è stato stampato. Premi di nuovo Stampa/;
  const sheet = (page: Page) => page.locator("#document");
  /** The person leaves the page or comes back. Gives whether the document is in sight right then. */
  const turn = (page: Page, away: boolean) =>
    page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      const state = hidden ? "hidden" : "visible";
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
      document.dispatchEvent(new Event("visibilitychange"));
      return document.getElementById("document")?.getClientRects().length !== 0;
    }, away);
  const held = () => {
    let release = () => {};
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { wait, release };
  };

  it("shows the document of the sample plugin with a neutral title and asks nothing else", async () => {
    await visit(plain.path, async (page, seen) => {
      await page.getByRole("heading", { name: "Panel plan" }).waitFor();
      await page.getByRole("img", { name: "Front view: 4 × 60 cm" }).waitFor();
      expect(await page.getByRole("row").count()).toBe(5);
      expect(await page.title()).toBe("Il tuo documento");
      expect(await status(page).textContent()).toBe("");
      // The page itself never says who the document is about.
      expect(await page.content()).not.toContain(NAME);
      expect(seen.requests.filter((each) => !each.endsWith("/favicon.ico"))).toEqual([
        `GET ${base}${plain.path}`,
        `GET ${base}/appearance/font?key=inter`,
        `POST ${base}${plain.path}`,
      ]);
      expect(seen.errors).toEqual([]);
      await page.getByRole("link", { name: "Torna al contatto" }).click();
      await page.locator("#contact").waitFor();
      expect(new URL(page.url()).pathname).toBe(`/contacts/${plain.contact}`);
    });
  });

  it("keeps the style of the document away from the bar, and the bar above it", async () => {
    const bar = (page: Page) =>
      page.evaluate(() =>
        [...document.querySelectorAll("header, header *")].map((item) => {
          const { color, backgroundColor, display, letterSpacing, zIndex, position, fontFamily } =
            getComputedStyle(item);
          return [
            item.id || item.tagName,
            [color, backgroundColor, display, letterSpacing, zIndex, position, fontFamily],
          ];
        }),
      );
    let before: unknown;
    await visit(plain.path, async (page) => {
      await page.getByRole("heading", { name: "Panel plan" }).waitFor();
      before = await bar(page);
    });
    await visit(rude.path, async (page) => {
      await page.getByRole("heading", { name: "Foglio <b>uno</b>" }).waitFor();
      expect(await bar(page)).toEqual(before);
      // Every point of the bar belongs to Weft, also after a scroll down and to the side.
      for (const [x, y] of [
        [0, 0],
        [600, 900],
      ] as const) {
        await page.evaluate((to) => window.scrollTo(to[0], to[1]), [x, y] as const);
        const covered = await page.evaluate(() => {
          const { left, right, top, bottom } = (
            document.querySelector("header") as HTMLElement
          ).getBoundingClientRect();
          const found = new Set<string>();
          for (let at = Math.max(left, 0) + 2; at < Math.min(right, innerWidth); at += 20)
            for (let down = top + 1; down < bottom; down += 8)
              if (!document.elementFromPoint(at, down)?.closest("header"))
                found.add(`${at},${down}`);
          return { found: [...found], top };
        });
        expect(covered).toEqual({ found: [], top: 0 });
      }
      await print(page).click();
      await until(() => printed(page)).toBe(1);
    });
  });

  it("applies the style, the variables, the font and the clip of the document", async () => {
    await visit(rude.path, async (page, seen) => {
      const mono = page.locator(".mono");
      await mono.waitFor();
      const found = await page.evaluate(() => {
        const root = (window as unknown as Marked).root as ShadowRoot;
        const at = (selector: string) => root.querySelector(selector) as HTMLElement;
        const wide = at(".mono").getBoundingClientRect().width;
        const letters = at(".mono");
        letters.textContent = "MMMMMMMMMM";
        const half = at(".half").getBoundingClientRect();
        at("svg").scrollIntoView({ block: "center" });
        const drawn = at("svg").getBoundingClientRect();
        const hit = (share: number) =>
          root.elementFromPoint(drawn.left + drawn.width * share, drawn.top + drawn.height / 2)
            ?.classList[0];
        return {
          // Only a font with letters of one width gives the same measure twice.
          same: Math.abs(wide - letters.getBoundingClientRect().width) < 0.5,
          fonts: [...document.fonts]
            .filter(({ family }) => family !== "weft\u00b7bar")
            .map(({ status }) => status),
          share: at(".share").offsetWidth / (at("article") as HTMLElement).offsetWidth,
          half: half.width > 0,
          hits: [hit(0.25), hit(0.75)],
          color: getComputedStyle(at("article p")).color,
          lang: (at("article").closest("[lang]") as HTMLElement).lang,
        };
      });
      expect(found).toEqual({
        same: true,
        fonts: ["loaded"],
        share: 0.25,
        half: true,
        hits: ["half", undefined],
        color: "rgb(255, 0, 0)",
        lang: "it",
      });
      expect(seen.errors).toEqual([]);
    });
  });

  it("follows a link inside the document, also with the keyboard, and keeps the address", async () => {
    await visit(rude.path, async (page) => {
      const link = page.getByRole("link", { name: "Vai alla fine" });
      await link.waitFor();
      const address = page.url();
      await link.focus();
      await page.keyboard.press("Enter");
      const end = page.getByRole("heading", { name: "Fine" });
      await until(() => end.evaluate((item) => item.matches(":focus"))).toBe(true);
      expect(await end.evaluate((item) => item.getBoundingClientRect().top)).toBeLessThan(700);
      // The bar does not hide the place where the link goes.
      expect(await end.evaluate((item) => item.getBoundingClientRect().top)).toBeGreaterThan(40);
      expect(page.url()).toBe(address);
    });
  });

  it("writes in the history before it prints, and does not print when Weft does not answer", async () => {
    const mine = await make(RUDE_TREE);
    await visit(mine.path, async (page) => {
      await page.locator(".mono").waitFor();
      let counted: number | null | undefined;
      stage.before = async () => {
        counted = await page.evaluate(() => (window as unknown as Marked).printed);
        return undefined;
      };
      await print(page).click();
      await until(() => printed(page)).toBe(1);
      expect([counted, await prints(mine.contact)]).toEqual([0, 1]);
      stage.before = async () => undefined;
      // The menu of the browser: the page can only say that it happened.
      await page.evaluate(() => dispatchEvent(new Event("beforeprint")));
      await until(() => prints(mine.contact)).toBe(2);

      stage.offline = true;
      await print(page).click();
      await until(() => status(page).textContent()).toMatch(NOT_PRINTED);
      expect([await printed(page), await prints(mine.contact)]).toEqual([1, 2]);
      // Without an answer the document is out of sight too.
      expect(await sheet(page).isVisible()).toBe(false);
      stage.offline = false;
      await print(page).click();
      await until(() => printed(page)).toBe(2);
      expect(await status(page).textContent()).toBe("");
      expect(await prints(mine.contact)).toBe(3);
    });
  });

  it("takes the document away when the consent ends, however the page learns it", async () => {
    const mine = await make(RUDE_TREE);
    const open = async (page: Page) => page.locator(".mono").waitFor();
    // Between the page and its question: the withdrawal comes first.
    let ended = false;
    const other = await make(RUDE_TREE);
    stage.before = async () => {
      if (!ended) await consent(other.contact, "no");
      ended = true;
      return undefined;
    };
    await visit(other.path, async (page) => {
      await until(() => status(page).textContent()).toMatch(GONE);
      expect(await empty(page)).toBe(true);
    });
    stage.before = async () => undefined;
    await visit(mine.path, async (page) => {
      await open(page);
      const second = await page.context().newPage();
      await second.goto(base + mine.path);
      await open(second);
      await consent(mine.contact, "no");
      // One tab comes back, the other goes to print.
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await until(() => status(page).textContent()).toMatch(GONE);
      expect([await empty(page), await print(page).isDisabled()]).toEqual([true, true]);
      await print(second).click();
      await until(() => status(second).textContent()).toMatch(GONE);
      expect([await empty(second), await printed(second)]).toEqual([true, 0]);
      expect(await prints(mine.contact)).toBe(0);
      const again = await page.reload();
      expect(again?.status()).toBe(404);
      expect(await status(page).textContent()).toMatch(GONE);
      expect(await page.locator("#document, #print, script").count()).toBe(0);
    });
  });

  it("asks again while it is in front, and closes when the consent has ended", async () => {
    const mine = await make(RUDE_TREE);
    await visit(
      mine.path,
      async (page) => {
        await page.locator(".mono").waitFor();
        await page.clock.runFor(31_000);
        await until(() => stage.asked).toEqual(["open", "check"]);
        expect(await sheet(page).isVisible()).toBe(true);
        expect(await status(page).textContent()).toBe("");
        await consent(mine.contact, "no");
        await page.clock.runFor(31_000);
        await until(() => status(page).textContent()).toMatch(GONE);
        expect([await empty(page), await print(page).isDisabled()]).toEqual([true, true]);
        // It is over: the page asks nothing more.
        const { length } = stage.asked;
        await page.clock.runFor(70_000);
        expect(stage.asked).toHaveLength(length);
      },
      {},
      true,
    );
  });

  it("hides the document when an answer is missing, and shows it at the same place after one", async () => {
    const mine = await make(RUDE_TREE);
    await visit(
      mine.path,
      async (page) => {
        await page.locator(".mono").waitFor();
        await page.evaluate(() => scrollTo(0, 700));
        // Held for ever: the page waits five seconds for the word that the document may stay.
        const { wait, release } = held();
        stage.after = () => wait;
        await page.clock.runFor(31_000);
        await until(() => status(page).textContent()).toMatch(FAILED);
        expect([await sheet(page).isVisible(), await print(page).isDisabled()]).toEqual([
          false,
          true,
        ]);
        release();
        stage.after = async () => {};
        stage.before = async () => new Response(null, { status: 503 });
        await page.getByRole("button", { name: "Riprova" }).click();
        await page.clock.runFor(8000);
        expect(await sheet(page).isVisible()).toBe(false);
        // The page asks again by itself.
        stage.before = async () => undefined;
        await until(async () => {
          await page.clock.runFor(2000);
          return sheet(page).isVisible();
        }).toBe(true);
        expect(await status(page).textContent()).toBe("");
        expect(await page.evaluate(() => scrollY)).toBe(700);
      },
      {},
      true,
    );
  }, 60_000);

  it.each(["offline", "an error of the server", "a withdrawal"])(
    "is out of sight as soon as the person leaves, and stays so on return with %s",
    async (what) => {
      const mine = await make(RUDE_TREE);
      await visit(mine.path, async (page) => {
        await page.locator(".mono").waitFor();
        expect(await turn(page, true)).toBe(false);
        const { length } = stage.asked;
        if (what === "offline") stage.offline = true;
        else if (what === "a withdrawal") await consent(mine.contact, "no");
        else stage.before = async () => new Response(null, { status: 503 });
        // Nothing is asked while nobody looks.
        await page.waitForTimeout(1500);
        expect(stage.asked).toHaveLength(length);
        expect(await turn(page, false)).toBe(false);
        await until(() => status(page).textContent()).toMatch(
          what === "a withdrawal" ? GONE : FAILED,
        );
        expect([await sheet(page).isVisible(), await print(page).isDisabled()]).toEqual([
          false,
          true,
        ]);
        if (what === "a withdrawal") return expect(await empty(page)).toBe(true);
        stage.offline = false;
        stage.before = async () => undefined;
        await until(() => sheet(page).isVisible()).toBe(true);
        expect(await print(page).isEnabled()).toBe(true);
      });
    },
    30_000,
  );

  it("does not open the print with an answer that comes late or after the person left", async () => {
    const mine = await make(RUDE_TREE);
    await visit(mine.path, async (page) => {
      await page.locator(".mono").waitFor();
      const press = async () => {
        const answered = held();
        const { wait, release } = held();
        stage.after = async (op) => {
          if (op !== "print") return;
          answered.release();
          await wait;
        };
        await print(page).click();
        await answered.wait;
        return release;
      };
      // Weft said yes, the person left and came back, and only then the answer arrives.
      let release = await press();
      await turn(page, true);
      await turn(page, false);
      await until(() => sheet(page).isVisible()).toBe(true);
      release();
      await until(() => status(page).textContent()).toMatch(NOT_PRINTED);
      await page.waitForTimeout(500);
      expect(await printed(page)).toBe(0);
      // Weft said yes and the consent ended before the answer arrived, long after its time.
      release = await press();
      await consent(mine.contact, "no");
      await until(() => status(page).textContent()).toMatch(GONE);
      release();
      await page.waitForTimeout(500);
      expect([await printed(page), await empty(page)]).toEqual([0, true]);
      // What was asked is in the history, also when no paper came out.
      expect(await prints(mine.contact)).toBe(2);
    });
  }, 40_000);

  it("keeps a hidden document off the paper, and one in sight on it to the end", async () => {
    await visit(plain.path, async (page) => {
      await page.getByRole("heading", { name: "Panel plan" }).waitFor();
      await page.emulateMedia({ media: "print" });
      const paper = (event?: string) =>
        page.evaluate((name) => {
          if (name) dispatchEvent(new Event(name));
          return document.getElementById("document")?.getClientRects().length !== 0;
        }, event);
      expect(await paper("beforeprint")).toBe(true);
      expect(await turn(page, true)).toBe(true);
      expect(await paper("afterprint")).toBe(false);
      expect(await paper("beforeprint")).toBe(false);
    });
  });

  it("offers to try again when the network fails", async () => {
    let down = true;
    // A browser may repeat a request by itself, so the network stays down until the page says so.
    stage.before = async () => {
      if (down) throw new Error("The network of the test");
      return undefined;
    };
    await visit(plain.path, async (page) => {
      const again = page.getByRole("button", { name: "Riprova" });
      await again.waitFor();
      expect(await print(page).isDisabled()).toBe(true);
      down = false;
      await again.click();
      await page.getByRole("heading", { name: "Panel plan" }).waitFor();
      expect(await again.isVisible()).toBe(false);
    });
  });

  it.each([
    ["a phone", { width: 320, height: 640 }, 1],
    ["text at 200%", { width: 500, height: 350 }, 2],
  ] as const)("fits %s without moving sideways", async (_name, viewport, text) => {
    await visit(
      plain.path,
      async (page) => {
        await page.getByRole("heading", { name: "Panel plan" }).waitFor();
        await page.evaluate((times) => {
          document.documentElement.style.fontSize = `${times * 100}%`;
        }, text);
        const found = await page.evaluate(() => {
          const root = (window as unknown as Marked).root as ShadowRoot;
          return {
            wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            cut: [...root.querySelectorAll("h1,h2,p,td,th,figcaption")]
              .filter((item) => item.scrollWidth > item.clientWidth + 1)
              .map((item) => item.textContent),
            size: Number.parseFloat(getComputedStyle(root.querySelector("p") as Element).fontSize),
            low: [...document.querySelectorAll<HTMLElement>("header a, header button")]
              .filter((item) => !item.hidden && item.offsetHeight < 44)
              .map((item) => item.id),
          };
        });
        expect(found).toEqual({ wide: 0, cut: [], size: 16 * text, low: [] });
      },
      { viewport },
    );
  });

  describe("with a link", () => {
    const LINK = /^http:\/\/127\.0\.0\.1:\d+\/document#[\w-]{43}$/;
    const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
    const state = (page: Page) => page.locator("#state");
    const address = (page: Page) => page.locator("#address").inputValue();
    /** Opens the part of the link and makes one. */
    const share = async (page: Page) => {
      await button(page, "Link").click();
      await button(page, "Crea il link").click();
      await page.locator("#code").waitFor();
      return address(page);
    };
    const guest = (
      link: string,
      use: (page: Page, seen: Seen) => Promise<void>,
      set: BrowserContextOptions = {},
      clock = false,
    ) => visit(link.slice(base.length), use, { locale: "it-IT", ...set }, clock, true);
    const OVER = "Questo link non è più attivo. Chiedi a chi te lo ha dato.";
    const wide = (page: Page) =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );

    it("is made, shown, renewed and closed with the keyboard", async () => {
      const { path, contact } = await make(sample("en"));
      await visit(path, async (page, seen) => {
        await page.getByRole("heading", { name: "Panel plan" }).waitFor();
        await page.evaluate(() =>
          document.addEventListener("copy", () => {
            const field = document.activeElement as HTMLInputElement;
            document.title = field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? 0);
          }),
        );
        const press = async (name: string, back = "") => {
          const target = button(page, name);
          await target.waitFor();
          // By Tab from where the focus is, as far as the bar and this part go.
          for (let i = 0; i < 12; i++) {
            if (await target.evaluate((item) => item === document.activeElement)) break;
            await page.keyboard.press(`${engine === "webkit" ? "Alt+" : ""}${back}Tab`);
          }
          expect(await target.evaluate((item) => item === document.activeElement), name).toBe(true);
          await page.keyboard.press("Enter");
        };
        await press("Link");
        await until(() => state(page).textContent()).toBe("Non c'è un link attivo.");
        await press("Crea il link");
        await page.getByRole("img", { name: "Codice QR del link" }).waitFor();
        const first = await address(page);
        expect(first).toMatch(LINK);
        const end = new Date(Date.now() + 30 * 86_400_000);
        expect(await page.locator("#until").textContent()).toBe(
          `Vale fino al ${end.toLocaleDateString("it", { dateStyle: "long" })}`,
        );
        // The code is the address, module by module, dark on white with four modules around it.
        const code = qrcode(0, "M");
        code.addData(first);
        code.make();
        const size = code.getModuleCount();
        const seenCode = await page.evaluate((n) => {
          const pen = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;
          const dark = new Path2D(document.getElementById("dark")?.getAttribute("d") ?? "");
          const svg = document.getElementById("code") as unknown as SVGSVGElement;
          const { width, height } = svg.getBoundingClientRect();
          return {
            modules: Array.from({ length: n * n }, (_, i) =>
              pen.isPointInPath(dark, (i % n) + 0.5, Math.floor(i / n) + 0.5),
            ),
            box: svg.getAttribute("viewBox"),
            ground: getComputedStyle(svg).backgroundColor,
            width,
            height,
          };
        }, size);
        expect(seenCode.modules).toEqual(
          Array.from({ length: size * size }, (_, i) =>
            code.isDark(Math.floor(i / size), i % size),
          ),
        );
        expect(seenCode.box).toBe(`-4 -4 ${size + 8} ${size + 8}`);
        expect(seenCode.ground).toBe("rgb(255, 255, 255)");
        // Ten centimetres for a phone at one metre, on a tablet with 132 pixels for each inch.
        expect(seenCode.width / 132).toBeGreaterThan(10 / 2.54);
        expect(seenCode.height).toBe(seenCode.width);
        await press("Copia l'indirizzo");
        expect(await page.title()).toBe(first);
        expect(await page.locator("#copied").textContent()).toBe("Indirizzo copiato.");
        await press("Rinnova il link");
        await until(() => address(page)).not.toBe(first);
        const second = await address(page);
        expect(second).toMatch(LINK);
        await guest(first, async (other) => until(() => status(other).textContent()).toBe(OVER));
        await guest(second, async (other) =>
          other.getByRole("heading", { name: "Panel plan" }).waitFor(),
        );
        // Closed and opened again, the part has the date and not the code.
        await press("Link", "Shift+");
        expect(await page.locator("#share").isVisible()).toBe(false);
        await press("Link");
        await until(() => state(page).textContent()).toMatch(/^Un link vale fino al \d/);
        expect(await address(page)).toBe("");
        await press("Chiudi il link");
        await until(() => state(page).textContent()).toMatch(/^Il link è chiuso/);
        await guest(second, async (other) => until(() => status(other).textContent()).toBe(OVER));
        const secrets = [first, second].map((each) => each.slice(each.indexOf("#") + 1));
        for (const secret of secrets) {
          expect(seen.requests.join()).not.toContain(secret);
          expect(await page.locator("body").innerHTML()).not.toContain(secret);
        }
        expect(seen.errors).toEqual([]);
      });
      const { rows } = await admin.query(
        `select replace(action_id,'core.plugin.document.link_','') as act from weft.audit_facts
         where action_id like 'core.plugin.document.link%' and target_id=$1 order by occurred_at`,
        [contact],
      );
      expect(rows.map((row) => row.act)).toEqual(["make", "renew", "close"]);
    });

    it("leaves the screen by itself after three minutes, and still opens", async () => {
      const { path } = await make(sample("en"));
      await visit(
        path,
        async (page) => {
          const link = await share(page);
          await page.clock.runFor(170_000);
          expect(await address(page)).toBe(link);
          await page.clock.runFor(11_000);
          await until(() => address(page)).toBe("");
          expect(await page.locator("#code").isVisible()).toBe(false);
          expect(await page.locator("#dark").getAttribute("d")).toBeNull();
          expect(await state(page).textContent()).toMatch(/^Il codice ha lasciato lo schermo/);
          // The clock can jump over the check of that moment, and then the page asks again.
          await until(() => button(page, "Rinnova il link").isVisible()).toBe(true);
          await guest(link, async (other) =>
            other.getByRole("heading", { name: "Panel plan" }).waitFor(),
          );
        },
        {},
        true,
      );
      // Firefox takes long to run three minutes of its clock.
    }, 120_000);

    it("says what it does not know when an answer is lost, and closes with the document", async () => {
      const { path, contact } = await make(sample("en"));
      await visit(path, async (page) => {
        await button(page, "Link").click();
        stage.after = async (op) => {
          if (op === "make") stage.offline = true;
        };
        // The link was made and its code never came: nobody can have it.
        stage.before = async (op) =>
          op === "make" ? new Response(null, { status: 503 }) : undefined;
        await button(page, "Crea il link").click();
        await until(() => state(page).textContent()).toMatch(/^Weft non ha risposto in tempo/);
        stage.before = async () => undefined;
        stage.after = async () => {};
        await button(page, "Riprova").click();
        await until(() => state(page).textContent()).toBe("Non c'è un link attivo.");
        await button(page, "Crea il link").click();
        await page.locator("#code").waitFor();
        expect(await turn(page, true)).toBe(false);
        expect(await page.locator("#code").isVisible()).toBe(false);
        await turn(page, false);
        await page.locator("#code").waitFor();
        const link = await address(page);
        await consent(contact, "no");
        await turn(page, true);
        await turn(page, false);
        await until(() => status(page).textContent()).toMatch(GONE);
        expect(await page.locator("#share").isVisible()).toBe(false);
        expect(await address(page)).toBe("");
        await guest(link, async (other) => until(() => status(other).textContent()).toBe(OVER));
      });
    });

    it("has no controls for a person who only reads", async () => {
      const roles = await admin.query(
        "delete from weft.role_grants where resource='contact' and operation='update' returning *",
      );
      try {
        await visit(plain.path, async (page) => {
          await page.getByRole("heading", { name: "Panel plan" }).waitFor();
          await until(() => print(page).isEnabled()).toBe(true);
          expect(await page.locator("#link, #share").count()).toBe(0);
        });
      } finally {
        for (const row of roles.rows)
          await admin.query(
            "insert into weft.role_grants select * from jsonb_populate_record(null::weft.role_grants,$1)",
            [JSON.stringify(row)],
          );
      }
    });

    it("opens for the person of the document, and closes at the next check after a withdrawal", async () => {
      const { path, contact } = await make(sample("en"));
      let link = "";
      await visit(path, async (page) => {
        link = await share(page);
      });
      const secret = link.slice(link.indexOf("#") + 1);
      await guest(
        link,
        async (page, seen) => {
          await page.getByRole("heading", { name: "Panel plan" }).waitFor();
          expect(await page.title()).toBe("Il tuo documento");
          expect(await page.locator("header").innerText()).toMatch(
            /^Il tuo documento\s+Stampa\s*$/,
          );
          expect(await page.content()).not.toContain(NAME);
          await print(page).click();
          await until(() => printed(page)).toBe(1);
          // The visits and the prints of the person are not written down.
          expect(await prints(contact)).toBe(0);
          expect(stage.asked.slice(-2)).toEqual(["open", "check"]);
          await consent(contact, "no");
          expect(await sheet(page).isVisible()).toBe(true);
          await page.clock.runFor(31_000);
          await until(() => status(page).textContent()).toBe(OVER);
          expect([await sheet(page).isVisible(), await empty(page)]).toEqual([false, true]);
          expect(seen.requests.join()).not.toContain(secret);
          expect(seen.errors.filter((line) => !line.includes("404"))).toEqual([]);
        },
        {},
        true,
      );
      // Nothing, something wrong and a link that was: one page.
      for (const wrong of ["", "#", "#x", `#${"a".repeat(43)}`, `#${secret}`])
        await guest(`${base}/document${wrong}`, async (page) => {
          await until(() => status(page).textContent()).toBe(OVER);
          expect(await print(page).isDisabled()).toBe(true);
        });
      await guest(
        `${base}/document#x`,
        async (page) =>
          until(() => status(page).textContent()).toBe(
            "This link is no longer active. Ask whoever gave it to you.",
          ),
        { locale: "en-GB" },
      );
    });

    it("opens another secret of the same tab from the start", async () => {
      const links: string[] = [];
      for (const tree of [sample("en"), RUDE_TREE]) {
        const { path } = await make(tree);
        await visit(path, async (page) => void links.push(await share(page)));
      }
      await guest(links[0] as string, async (page) => {
        await page.getByRole("heading", { name: "Panel plan" }).waitFor();
        await page.evaluate((next) => location.assign(next), links[1] as string);
        await page.getByRole("heading", { name: "Foglio <b>uno</b>" }).waitFor();
        expect(await page.getByRole("heading", { name: "Panel plan" }).count()).toBe(0);
      });
    });

    it("fits in 390 pixels, and stays off the paper", async () => {
      const { path } = await make(sample("en"));
      const viewport = { width: 390, height: 844 };
      await visit(
        path,
        async (page) => {
          await page.getByRole("heading", { name: "Panel plan" }).waitFor();
          const before = await wide(page);
          const link = await share(page);
          expect(await wide(page)).toBe(before);
          const box = await page.locator("#code").boundingBox();
          expect(box?.width).toBeGreaterThan(350);
          expect((box?.x ?? 0) + (box?.width ?? 999)).toBeLessThanOrEqual(390);
          for (const name of ["Link", "Copia l'indirizzo", "Rinnova il link", "Chiudi il link"]) {
            const place = await button(page, name).boundingBox();
            expect(place?.height, name).toBeGreaterThanOrEqual(44);
            expect((place?.x ?? 0) + (place?.width ?? 999), name).toBeLessThanOrEqual(390);
          }
          await page.emulateMedia({ media: "print" });
          expect(await page.locator("#share").isVisible()).toBe(false);
          await guest(
            link,
            async (other) => {
              await other.getByRole("heading", { name: "Panel plan" }).waitFor();
              expect(await wide(other)).toBe(before);
            },
            { viewport },
          );
        },
        { viewport },
      );
    });
  });

  it("keeps the look that the document was made with, in a bar with the look of today", async () => {
    await install(false);
    await paint(PRESETS.warm, "dark");
    const made = await make(sample("en"));
    const heading = (page: Page) => page.getByRole("heading", { name: "Panel plan" });
    const drawn = (page: Page) =>
      page.evaluate(() => {
        const root = (window as unknown as Marked).root as ShadowRoot;
        const article = root.querySelector("article") as HTMLElement;
        // The width of one line, in the font of the document and in the one that follows it.
        const line = document.createElement("span");
        line.style.cssText = "position:absolute;white-space:nowrap;font-size:40px";
        line.textContent = "Quanto è largo? 1234567890";
        article.append(line);
        const own = line.offsetWidth;
        line.style.fontFamily = "system-ui, sans-serif";
        const other = line.offsetWidth;
        line.remove();
        const { color, fontSize, fontFamily } = getComputedStyle(article);
        return {
          color,
          size: Number.parseFloat(fontSize).toFixed(1),
          family: fontFamily.replaceAll('"', ""),
          title: getComputedStyle(root.querySelector("h1") as HTMLElement).color,
          paper: getComputedStyle(document.documentElement).backgroundColor,
          scheme: getComputedStyle(article).colorScheme,
          own,
          differs: Math.abs(own - other) > 4,
        };
      });
    const faces = async (page: Page) => (await worn(page.locator("header"))).faces.sort();
    const both = ["weft·bar loaded", "weft·document loaded"];
    const warm = pluginTheme(PRESETS.warm, "light").colors;
    let first: Awaited<ReturnType<typeof drawn>> | undefined;
    try {
      await visit(made.path, async (page, seen) => {
        await heading(page).waitFor();
        await until(() => faces(page)).toEqual(both);
        // A person who works in the dark has a dark bar, and the paper stays white.
        first = await drawn(page);
        expect(first).toMatchObject({
          color: rgb(warm["text-primary"]),
          title: rgb(warm["accent-text"]),
          size: "17.9",
          family: "weft·document, system-ui, sans-serif",
          paper: "rgb(255, 255, 255)",
          scheme: "light",
          differs: true,
        });
        const dark = await worn(page.locator("header"));
        expect(dark.background).toBe(rgb(pluginTheme(PRESETS.warm, "dark").colors["bg-chrome"]));
        expect(dark.scheme).toBe("dark");
        expect(Number.parseFloat(dark.size)).toBeCloseTo(17.92, 1);

        // The owner changes the look and the person the mode: the bar follows, and nothing else.
        await paint(PRESETS.sober, "light");
        await follow(page);
        const light = pluginTheme(PRESETS.sober, "light");
        await until(async () => (await worn(page.locator("header"))).background).toBe(
          rgb(light.colors["bg-chrome"]),
        );
        await until(() => stage.fonts).toEqual(["nunito", light.font]);
        await until(() => faces(page)).toEqual(both);
        expect(await drawn(page)).toEqual(first);
        expect(seen.errors).toEqual([]);
      });
      await visit(made.path, async (page) => {
        await heading(page).waitFor();
        expect(await drawn(page)).toEqual(first);
      });
      // The person of the document sees the same one. Nobody signed in there, so the bar has the
      // look of Weft, and the page asks for no font of the company.
      let address = "";
      await visit(made.path, async (page) => {
        await page.getByRole("button", { name: "Link", exact: true }).click();
        await page.getByRole("button", { name: "Crea il link", exact: true }).click();
        await page.locator("#code").waitFor();
        address = await page.locator("#address").inputValue();
      });
      stage.fonts = [];
      await visit(
        address.slice(base.length),
        async (page, seen) => {
          await heading(page).waitFor();
          expect(await drawn(page)).toEqual(first);
          const weft = pluginTheme(DEFAULT_THEME, "light");
          const bar = await worn(page.locator("header"));
          expect(bar.background).toBe(rgb(weft.colors["bg-chrome"]));
          expect(bar.faces).toEqual(["weft·document loaded"]);
          expect(stage.fonts).toEqual([]);
          expect(seen.errors).toEqual([]);
        },
        { locale: "it-IT" },
        false,
        true,
      );
    } finally {
      await paint(DEFAULT_THEME);
      await install(true);
    }
  });

  it("goes on paper without the bar", async () => {
    await visit(plain.path, async (page) => {
      await page.getByRole("heading", { name: "Panel plan" }).waitFor();
      await page.emulateMedia({ media: "print" });
      expect(await page.locator("header").isVisible()).toBe(false);
      const top = await page
        .getByRole("heading", { name: "Panel plan" })
        .evaluate((item) => item.getBoundingClientRect().top);
      expect(top).toBeLessThan(5);
      if (engine !== "chromium") return;
      const pdf = (await page.pdf({ preferCSSPageSize: true })).toString("latin1");
      // A4 in points, one sheet, and the neutral title.
      expect(pdf).toMatch(/\/MediaBox \[0 0 59[45][.\d]* 84[12][.\d]*\]/);
      expect(pdf.match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
      expect(pdf).toContain("/Title (Il tuo documento)");
    });
  });

  it("answers the same to everybody who may not open it", async () => {
    const [, , contact, , document] = plain.path.split("/");
    const paths = [
      `/contacts/${contact}/documents/${randomUUID()}`,
      `/contacts/${contact}/documents/x`,
      `/contacts/${rude.contact}/documents/${document}`,
    ];
    const ask = async (path: string, person: PersonActor, init: RequestInit = {}) => {
      const response = await fetch(base + path, {
        redirect: "manual",
        ...init,
        headers: { cookie: `weft.session_token=${await cookie(person)}`, ...init.headers },
      });
      return [response.status, await response.text()] as const;
    };
    const post = (origin: string, body = '{"op":"open"}', type = "application/json") => ({
      method: "POST",
      body,
      headers: { origin, "content-type": type },
    });
    const text = (body: string) =>
      body.replace(/nonce="[^"]+"/g, "").replaceAll(/[\da-f-]{36}/g, "");
    const answers = await Promise.all([
      ...paths.map((path) => ask(path, seller)),
      // The owner is not in charge of this contact.
      ask(plain.path, owner),
    ]);
    expect(answers.map(([code]) => code)).toEqual([404, 404, 404, 404]);
    expect(new Set(answers.map(([, body]) => text(body))).size).toBe(1);
    expect(await ask(paths[0] as string, seller, post(base))).toEqual([404, ""]);
    expect(await ask(plain.path, owner, post(base, '{"op":"print"}'))).toEqual([404, ""]);
    expect(await ask(plain.path, seller, post("https://example.test"))).toEqual([403, ""]);
    for (const body of ["", "{}", '{"op":"other"}', `{"op":"open","x":"${"y".repeat(99)}"}`])
      expect(await ask(plain.path, seller, post(base, body)), body).toEqual([400, ""]);
    expect((await ask(plain.path, seller, post(base, undefined, "text/plain")))[0]).toBe(400);
    const visitor = await fetch(base + plain.path, { redirect: "manual" });
    expect([visitor.status, visitor.headers.get("location")]).toEqual([303, `${base}/sign-in`]);
    const page = await fetch(base + plain.path, {
      headers: { cookie: `weft.session_token=${await cookie(seller)}` },
    });
    const nonce = /<script nonce="([^"]+)"/.exec(await page.text())?.[1];
    expect(page.headers.get("content-security-policy")).toBe(
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    );
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  });
});

it("closes with the plugin that is removed, and opens again when it is restored in time", async () => {
  await install(true);
  const { path } = await make(RUDE_TREE);
  const code = async () =>
    (
      await fetch(base + path, {
        headers: { cookie: `weft.session_token=${await cookie(seller)}` },
      })
    ).status;
  expect(await code()).toBe(200);
  await changePlugin(business, company, owner, "disable", PLUGIN, options());
  expect(await code()).toBe(200);
  const documents = (await personalDocumentCounts(business, company, owner)).get(PLUGIN) ?? 0;
  expect(
    await changePlugin(business, company, owner, "uninstall", PLUGIN, { ...options(), documents }),
  ).toEqual({ answer: "uninstalled" });
  expect(await code()).toBe(404);
  // A private plugin comes back with its package.
  await install(false);
  expect(await code()).toBe(200);
}, 60_000);
