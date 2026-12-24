// SPDX-License-Identifier: AGPL-3.0-only
// The frame of a plugin screen, in Chromium, Firefox and WebKit. The document comes from the app's
// own proxy and route, with a real database and real signed packages. The page around it is a
// small one of this test: it opens the frame, takes its word and answers its calls.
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
  chromium,
  firefox,
  type Page,
  webkit,
} from "@playwright/test";
import {
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  createPrivatePluginPackage,
  createSite,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  type PersonActor,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  readRoles,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "@weft/core";
import * as gate from "@weft/core/plugin-barrier";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { NextRequest } from "next/server";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withScreen, workshopFiles } from "../../../../examples/workshop/package";
import { GET as frameRoute } from "../../app/plugins/[pluginId]/screens/[screen]/route";
import { closeBusinessPool, closePluginHostPool, closeRuntimePool } from "../../lib/database";
import { framePath, GUARD, PROOF } from "../../lib/plugin-screen/frame";
import { proxy } from "../../proxy";
import { hostileScript, LINKS, MOVES, OPERATION, REQUESTS } from "./hostile-screen";

const ENGINES = { chromium, firefox, webkit } as const;
const GUIDE = join(
  import.meta.dirname,
  "../../../../docs/site/content/docs/developers/plugins.mdx",
);
const WORKSHOP = join(import.meta.dirname, "../../../../examples/workshop");
const PLUGIN = "com.example.workshop";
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
let owner: PersonActor;
let seller: string;
let folder: string;
let packageDigest: string;
let server: Server;
let base: string;
let version = 0;

const PATH = "/around";
type Call = { operation: string; input: Record<string, unknown> };
/** What stands between the browser and the handlers, reset before each test. */
const stage = {
  /**
   * `true` is a frame with no policy and no guard, to prove that the test can see a leak.
   * "policy" is the policy alone, so the guard does not hide what the policy lets through.
   */
  bare: false as boolean | "policy",
  /** Changes the document of the frame on its way. */
  document: (html: string) => html,
  answer: (_call: Call, _attack: string): object | Promise<object> => ({ status: "failed" }),
  frames: [] as { url: string; headers: IncomingMessage["headers"] }[],
  /** How many times the document itself went out. */
  given: 0,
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

/**
 * The smallest page that does its two duties: one address for the frame, and its word. It gives
 * the frame no `sandbox` attribute, so the headers of the document alone have to hold.
 */
function around(): Response {
  const address = framePath(PLUGIN, "guide");
  return new Response(
    `<!doctype html><title>Around</title><header>Weft</header><div id="stage"></div><script nonce="test">
const frame = document.createElement("iframe");
frame.setAttribute("referrerpolicy", "no-referrer");
frame.src = "${address}?package=${packageDigest}";
frame.onload = () => {
  frame.onload = null;
  const { port1, port2 } = new MessageChannel();
  const post = (message) => port1.postMessage(JSON.stringify(message));
  port1.onmessage = async ({ data }) => {
    const { type, id, operation, input } = JSON.parse(data);
    if (type === "ready") {
      document.body.dataset.ready = "yes";
      post({ type: "open", locale: "en", colorScheme: "light" });
    }
    if (type === "close") document.body.dataset.closed = "yes";
    if (type !== "call") return;
    const answer = await fetch("/answer", { method: "POST", body: JSON.stringify({ operation, input }) });
    post({ type: "answer", id, answer: await answer.json() });
  };
  frame.contentWindow.postMessage("weft", "*", [port2]);
};
document.getElementById("stage").append(frame);
</script>`,
    {
      headers: {
        "content-type": "text/html",
        ...(stage.bare !== true && {
          "content-security-policy": `default-src 'none'; script-src 'nonce-test'; connect-src 'self'; frame-src ${base}${address}`,
        }),
      },
    },
  );
}

async function handle(request: NextRequest): Promise<Response> {
  if (request.nextUrl.pathname === PATH) return around();
  if (request.nextUrl.pathname === "/answer")
    return Response.json(
      await stage.answer((await request.json()) as Call, request.headers.get("x-attack") ?? ""),
    );
  const refused = await proxy(request);
  if (refused) return refused;
  const { pathname } = request.nextUrl;
  const names = pathname.split("/").map(decodeURIComponent);
  const [, room, first = "", kind, third = ""] = names;
  if (room === "plugins" && kind === "screens" && request.method === "GET") {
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
    return new Response(stage.document(html), { headers });
  }
  return new Response("nothing here", { status: 404 });
}

async function serve(incoming: IncomingMessage, outgoing: ServerResponse) {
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

/** Installs the next version of the sample plugin, with this script for its screen. */
async function install(script: string) {
  const files = withScreen(workshopFiles(WORKSHOP), script);
  const pkg = createPrivatePluginPackage({
    companyId: company,
    files: {
      ...files,
      "manifest.json": JSON.stringify({
        ...JSON.parse(files["manifest.json"]),
        version: `1.${version++}.0`,
      }),
    },
    publisherPrivateKey: publisher.privateKey,
    reviewerPrivateKey: reviewer.privateKey,
  });
  const raw = JSON.stringify(pkg);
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
  packageDigest = pkg.packageDigest;
}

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
  const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  await setPersonRoles(business, company, owner, seller, [sales?.id as string]);
  const site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, seller, [site]);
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
    bare: false,
    document: (html: string) => html,
    answer: () => ({ status: "failed" }),
    frames: [],
    given: 0,
  });
  arrived = new Set();
});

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

describe.each(Object.keys(ENGINES) as (keyof typeof ENGINES)[])(
  "frame of a screen in %s",
  (engine) => {
    let browser: Browser;
    let context: BrowserContext;

    beforeAll(async () => {
      browser = await ENGINES[engine].launch();
      await install(hostile());
    }, 60_000);
    afterAll(() => browser?.close());

    beforeEach(async () => {
      context = await browser.newContext({
        locale: "en-GB",
        viewport: { width: 1024, height: 768 },
      });
      context.setDefaultTimeout(6_000);
      await context.addCookies([cookie(await openFullSession(db, seller))]);
      return () => context.close();
    });

    const inside = (page: Page) => page.frameLocator("#stage iframe");
    interface Attack {
      page: Page;
      /** What the script says it saw. It fails after a while: a script that left says nothing. */
      report: Promise<unknown>;
    }
    /** Opens one page for each attack, all together. */
    async function attack(names: readonly string[]): Promise<Attack[]> {
      const reports = new Map<string, (report: unknown) => void>();
      stage.answer = ({ input }, name) => {
        if (input.next) return { status: "ok", attack: name };
        if (input.attack === name) reports.get(name)?.(input.report);
        return { status: "ok" };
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
          const page = await context.newPage();
          await page.setExtraHTTPHeaders({ "x-attack": names[index] as string });
          await page.goto(base + PATH);
          return { page, report };
        }),
      );
    }
    const one = async (name: string) => (await attack([name]))[0] as Attack;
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
    /** Closes the pages without protection, so nothing late from them counts later. */
    async function protect(by: false | "policy" = false) {
      await Promise.all(context.pages().map((page) => page.close()));
      stage.bare = by;
    }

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
      const { attacks, found } = await leaks(MOVES);
      expect(found).toEqual([]);
      expect(context.pages()).toHaveLength(MOVES.length);
      for (const { page } of attacks) {
        expect(page.url()).toBe(base + PATH);
        expect(await page.locator("header").innerText()).toBe("Weft");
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
        attacks.map(({ report }) => report),
      );
      expect(reopened).toEqual([]);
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

    it("leaves the history of the page around it alone", async () => {
      const page = await context.newPage();
      await page.goto(`${base}${PATH}?before`);
      let done = () => {};
      const tried = new Promise<void>((resolve) => {
        done = resolve;
      });
      stage.answer = ({ input }) => {
        if (!input.next) done();
        return { status: "ok", attack: "history" };
      };
      await page.goto(base + PATH);
      const before = await page.evaluate(() => history.length);
      await tried;
      await page.waitForTimeout(400);
      expect(page.url()).toBe(base + PATH);
      expect(await page.evaluate(() => history.length)).toBe(before);
    }, 15_000);

    it("runs no line of the publisher, and gives no word, without the finished guard", async () => {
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
        stage.given = 0;
        const { page, report } = await one("requests");
        await expect.poll(() => stage.given).toBe(1);
        await page.waitForTimeout(1_500);
        expect(await page.evaluate(() => document.body.dataset.ready)).toBeUndefined();
        expect(await inside(page).locator("h1").count()).toBe(0);
        expect(await Promise.race([report, page.waitForTimeout(100)])).toBeUndefined();
        await page.close();
      }
      stage.document = (html) => html;
      expect([...arrived]).toEqual([]);
    }, 25_000);

    it("gives the document to a frame of Weft and to nothing else", async () => {
      const { report } = await one("nothing");
      await report;
      const [frame] = stage.frames;
      if (!frame) throw new Error("no frame");
      expect((await fetch(frame.url, { redirect: "manual" })).status).toBe(303);
      expect((await context.request.get(frame.url)).status()).toBe(404);
      const tab = await context.newPage();
      expect((await tab.goto(frame.url))?.status()).toBe(404);
      // The same, from a link on a page of Weft.
      await tab.goto(`${base}/nothing`);
      await tab.evaluate((href) => {
        const link = Object.assign(document.createElement("a"), { href, textContent: "x" });
        document.body.append(link);
        link.click();
      }, frame.url);
      await expect.poll(() => stage.frames.length).toBe(3);
      // A page of another origin that frames it.
      elsewhere = `<iframe src="${frame.url}"></iframe>`;
      await tab.goto(`http://127.0.0.1:${port(outside.http)}/elsewhere`);
      await tab.waitForTimeout(700);
      expect(stage.frames.length).toBeGreaterThan(3);
      expect(stage.given).toBe(1);
    }, 15_000);

    it("tells the frame nothing of Weft, and keeps nothing from one opening to the next", async () => {
      const seen: Record<string, string>[] = [];
      for (let i = 0; i < 2; i++) {
        const { page, report } = await one("facts");
        seen.push((await report) as Record<string, string>);
        await page.close();
      }
      for (const facts of seen) {
        expect(facts).toMatchObject({ origin: "null", name: "", frame: "none" });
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

    it("runs the example of the guide as it is written", async () => {
      const guide = (await readFile(GUIDE, "utf8")).split("\n## Plugin screens\n")[1] ?? "";
      const example = /\n```js\n([\s\S]*?)\n```/.exec(guide)?.[1];
      if (!example) throw new Error("The guide has no example");
      await install(example);
      const calls: Call[] = [];
      stage.answer = (call) => {
        calls.push(call);
        return { status: "ok", output: { millimetres: 1200 } };
      };
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", ({ message }) => errors.push(message));
      await page.goto(base + PATH);
      await inside(page).getByText("1200 mm").waitFor();
      expect(calls).toEqual([{ operation: OPERATION, input: { width: 60, pieces: 2 } }]);
      await inside(page).getByRole("button", { name: "Close" }).click();
      await page.waitForFunction(() => document.body.dataset.closed === "yes");
      expect(errors).toEqual([]);
    }, 15_000);

    it("ends every call: with an answer, for a value that cannot be sent, and after the time", async () => {
      await install(`
const loop = {};
loop.loop = loop;
const write = (name) => ({ status }) => {
  document.body.append(Object.assign(document.createElement("p"), { textContent: name + " " + status }));
};
const inputs = { number: { n: 1n }, loop, long: "x".repeat(70_000), answered: { now: true }, silent: {} };
for (const name of Object.keys(inputs)) weft.call("${OPERATION}", inputs[name]).then(write(name));`);
      stage.answer = ({ input }) => (input.now ? { status: "ok" } : new Promise(() => {}));
      const page = await context.newPage();
      await page.clock.install();
      await page.goto(base + PATH);
      const lines = async () => (await inside(page).locator("p").allInnerTexts()).sort();
      const soon = ["answered ok", "long invalid", "loop invalid", "number invalid"];
      await expect.poll(lines).toEqual(soon);
      await page.clock.runFor(125_000);
      expect(await lines()).toEqual(soon);
      await page.clock.runFor(10_000);
      await expect.poll(lines).toEqual([...soon, "silent lost"]);
    }, 15_000);

    it("sends nothing of a call that is over when the port comes late", async () => {
      const calls: unknown[] = [];
      stage.answer = ({ input }) => {
        calls.push(input);
        return { status: "ok" };
      };
      const page = await context.newPage();
      await page.clock.install();
      // The port is given only when the test says so.
      await page.addInitScript(() => {
        if (window !== top) return;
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
        await page.goto(base + PATH);
        await page.waitForFunction(() => "give" in window);
        await page.clock.runFor(seconds * 1_000);
        await expect.poll(lines).toEqual(over);
        await page.evaluate(() => (window as unknown as { give(): void }).give());
        await page.waitForSelector("body[data-ready]");
        await page.waitForTimeout(200);
      };

      // The last call still waits, so the test sees that the queue leaves with the port.
      await late(
        `call("time"); call("number", { n: 1n }); setTimeout(call, 125_000, "fresh");`,
        ["number invalid", "time lost"],
        131,
      );
      expect(calls).toEqual([{ name: "fresh" }]);
      expect(await lines()).toEqual(["fresh ok", "number invalid", "time lost"]);

      await late(`call("before"); weft.close(); call("after");`, ["after lost", "before lost"]);
      expect(await page.locator("body[data-closed]").count()).toBe(1);
      expect(calls).toEqual([]);

      await late(`call("gone"); dispatchEvent(new Event("pagehide"));`, ["gone lost"]);
      expect(calls).toEqual([]);
    }, 30_000);
  },
);
