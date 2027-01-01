// SPDX-License-Identifier: AGPL-3.0-only
// From the screen of the sample plugin to a quote: the route that takes the proposed lines, the
// page that shows them and the actions behind it, with the real signed card, rights and prices.
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUSINESS_ROLE,
  cancelOrder,
  cancelQuote,
  changeDeliveryDays,
  changeQuoteRule,
  checkRegime,
  createContact,
  createCustomRole,
  createOrder,
  createOwner,
  createPerson,
  createPriceList,
  createPrivatePluginPackage,
  createProduct,
  createQuote,
  createSite,
  createVariant,
  deliveryDays,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  installOfficialPlugin,
  installPrivatePlugin,
  issueInstallCode,
  JOBS_ROLE,
  linkPrice,
  listPrices,
  listQuotes,
  openQuotePrintDownload,
  type PersonActor,
  parsePrivateTrustConfig,
  printQuote,
  RUNTIME_ROLE,
  readOrder,
  readOrderCancellation,
  readOrderProduction,
  readQuoteDocument,
  readRoles,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  setSurcharge,
  VENDITE_ID,
  withCompany,
} from "@weft/core";
import { createTestDatabase, openFullSession, type TestDatabase } from "@weft/core/testing";
import { NextRequest } from "next/server";
import type pg from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { withShelf, workshopFiles } from "../../../../examples/workshop/package";
import * as gate from "../../../../packages/core/src/plugin-runner/gate";
import { acceptQuoteFixture } from "../../../../packages/core/test/paper-fixture.ts";
import { POST as proposeRoute } from "../../app/contacts/[id]/screens/[pluginId]/[screen]/propose/route";
import { GET as screenRoute } from "../../app/contacts/[id]/screens/[pluginId]/[screen]/route";
import { POST as paperRoute } from "../../app/vendite/quotes/[id]/accept/route";
import QuotePage from "../../app/vendite/quotes/[id]/page";
import { completeDraftPartAction, completeOrderPartAction } from "../../app/vendite/quotes/actions";
import { saveProposalAction, showProposalAction } from "../../app/vendite/quotes/new/actions";
import NewQuotePage from "../../app/vendite/quotes/new/page";
import { changeDeliveryDaysAction } from "../../app/vendite/tax/actions";
import { closeBusinessPool, closePluginHostPool, closeRuntimePool } from "../../lib/database";
import type { BoxAnswer, BoxRequest } from "../../lib/quote-proposal";
import { fakeRequest, resetFakeRequest } from "../fake-request";

vi.mock("next/headers", () => import("../fake-request"));

const BASE = "http://127.0.0.1:3100";
const SECRET = randomUUID() + randomUUID();
const WORKSHOP = join(import.meta.dirname, "../../../../examples/workshop");
const PLUGIN = "com.example.workshop";
const KIND = "workshop.shelf";
const NAME = "Anna Bianchi";
const company = randomUUID();
const publisher = generateKeyPairSync("ed25519");
const reviewer = generateKeyPairSync("ed25519");
const trustText = encodePrivateTrustConfig({
  reviewerActive: reviewer.publicKey,
  publishers: { bottega: [publisher.publicKey] },
});
let db: TestDatabase;
let business: pg.Pool;
let folder: string;
let owner: PersonActor;
let seller: PersonActor;
/** Reads contacts and quotes, and creates none. */
let reader: PersonActor;
let contact: string;
let list: string;
let oak: string;
let packageDigest: string;

const cookieOf = (person: PersonActor) => {
  const token = (person.credential as { session: string }).session;
  const signed = createHmac("sha256", SECRET).update(token).digest("base64");
  return `weft.session_token=${encodeURIComponent(`${token}.${signed}`)}`;
};
const as = (person: PersonActor) => {
  resetFakeRequest({ cookie: "en" });
  fakeRequest.headers.set("cookie", `${cookieOf(person)}; weft_locale=en`);
};
const shelf = (data: object = {}, right = "oil") => ({
  kind: KIND,
  data: {
    model: "oak",
    width: 80,
    parts: [
      { part: "left", finish: "raw" },
      { part: "right", finish: right },
    ],
    ...data,
  },
});

async function propose(
  lines: unknown,
  {
    person = seller,
    origin = BASE,
    digest = packageDigest,
    id = contact,
    named = {} as { key?: unknown; open?: unknown },
  } = {},
) {
  as(person);
  const response = await proposeRoute(
    new Request(`${BASE}/contacts/${id}/screens/${PLUGIN}/shelf/propose`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", cookie: cookieOf(person) },
      body: JSON.stringify({ package: digest, ...named, lines }),
    }),
    { params: Promise.resolve({ id, pluginId: PLUGIN, screen: "shelf" }) },
  );
  const said = (await response.json()) as { status: string; text?: string; href?: string };
  return { code: response.status, ...said };
}
/** The page of this address, as the browser asks for it after the proposal. */
async function open(href: string, person = seller) {
  as(person);
  const query = Object.fromEntries(new URL(href, BASE).searchParams);
  return renderToStaticMarkup(await NewQuotePage({ searchParams: Promise.resolve(query) }));
}
/** Where an action or a page sends the browser, in place of the present address. */
async function sentTo(work: Promise<unknown>): Promise<string | undefined> {
  const error = await work.then(
    () => undefined,
    (reason) => reason,
  );
  return /^NEXT_REDIRECT;replace;([^;]*);/.exec(String(error?.digest))?.[1];
}
/** What the box keeps for this address. */
const boxOf = (href: string, more: Partial<BoxRequest> = {}): BoxRequest => {
  const query = new URL(href, BASE).searchParams;
  return {
    id: query.get("proposal") as string,
    contactId: query.get("contact") as string,
    quoteId: "",
    discount: "",
    lines: (JSON.parse(query.get("lines") as string) as ReturnType<typeof shelf>[]).map((line) => ({
      ...line,
      quantity: "1",
      category: null,
      discount: "",
    })),
    ...more,
  };
};
const viewOf = (answer: BoxAnswer) => {
  if (!("view" in answer)) throw new Error(answer.problem);
  return answer.view;
};
const saveOf = (request: BoxRequest, answer: BoxAnswer) => ({
  ...request,
  title: "Entrance",
  dealId: "",
  seen: viewOf(answer).lines.flatMap(({ seen }) => (seen ? [seen] : [])),
  total: viewOf(answer).seenTotal,
});
const quotes = async () => (await listQuotes(business, company, seller, contact)).map((q) => q.id);

/** Signs these files, reads what the owner approves, and installs them. */
async function installPackage(files: Record<string, string>) {
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: company,
      files,
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const trust = parsePrivateTrustConfig(trustText);
  const seen = inspectPrivatePluginPackage(raw, company, trust, "en");
  if (!seen.ok) throw new Error(seen.answer);
  const { consentDigest, packageDigest: digest } = seen.preview;
  const options = { store: folder, trust };
  const answer = await installPrivatePlugin(business, company, owner, raw, consentDigest, options);
  return { answer, digest };
}

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "weft-proposal-"));
  await writeFile(join(folder, "trust.json"), trustText);
  db = await createTestDatabase();
  business = db.pool(BUSINESS_ROLE);
  const runtime = db.pool(RUNTIME_ROLE);
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  for (const [name, value] of Object.entries({
    WEFT_DATABASE_URL: db.urlFor(RUNTIME_ROLE),
    WEFT_BUSINESS_DATABASE_URL: db.urlFor(BUSINESS_ROLE),
    WEFT_JOBS_DATABASE_URL: db.urlFor(JOBS_ROLE),
    WEFT_COMPANY_ID: company,
    WEFT_AUTH_SECRET: SECRET,
    WEFT_BASE_URL: BASE,
    WEFT_PRIVATE_PLUGIN_KEYS: join(folder, "trust.json"),
    WEFT_PLUGIN_ARTEFACT_STORE: folder,
    WEFT_FILE_ROOT: folder,
  }))
    vi.stubEnv(name, value);
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  const hash = async () => "hash-of-the-fixture-password";
  const actor = async (id: string): Promise<PersonActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  });
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, owner.id, [site]);
  for (const id of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(business, company, owner, id);
  await selectRegime(business, company, owner, "it");
  const person = async (name: string, role: string) => {
    const email = `${name.toLowerCase()}@example.test`;
    const id = await createPerson(business, company, owner, { name, email }, hash);
    await setPersonRoles(business, company, owner, id, [role]);
    await setPersonSites(business, company, owner, id, [site]);
    return actor(id);
  };
  const sales = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  seller = await person("Giulia", sales?.id as string);
  const reads = await createCustomRole(business, company, owner, {
    name: "Showroom",
    required: false,
    bundles: [
      { resource: "contact", operation: "read", fields: ["name"], scope: "site" },
      { resource: "quote", operation: "read", fields: ["title"], scope: "site" },
    ],
  } as never);
  reader = await person("Luca", reads);
  contact = await createContact(business, company, seller, {
    kind: "person",
    name: NAME,
    siteId: site,
    source: "walk_in",
  });

  const installed = await installPackage(withShelf(WORKSHOP, workshopFiles(WORKSHOP)));
  expect(installed.answer).toEqual({ answer: "installed" });
  packageDigest = installed.digest;

  const product = await createProduct(business, company, owner, "Shelf");
  list = await createPriceList(business, company, owner, "Showroom prices", "EUR", true);
  oak = await createVariant(business, company, owner, product, "Oak 80");
  await setPrice(business, company, owner, list, oak, 12_200n);
  const [price] = await listPrices(business, company, owner);
  if (!price) throw new Error("No price");
  await linkPrice(business, company, owner, price.id, KIND, { model: "oak", width: 80 }, price);
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all([closeRuntimePool(), closeBusinessPool(), closePluginHostPool()]);
  await db?.drop();
  if (folder) await rm(folder, { recursive: true, force: true });
});

/** The owner changes the price of the shelf, from the one of today. */
async function priceShelf(amount: bigint) {
  const today = (await listPrices(business, company, owner)).find((one) => one.variantId === oak);
  if (!today) throw new Error("No price");
  await setPrice(business, company, owner, list, oak, amount, today);
}

beforeEach(() => priceShelf(12_200n));

it("requires a fresh turn and the explicit confirmation of the reviewed publication", async () => {
  const { href } = await propose([shelf()]);
  const box = boxOf(href!);
  as(seller);
  await sentTo(saveProposalAction(saveOf(box, await showProposalAction(box))));
  const q = box.id;
  const args = [business, company, seller, q] as const;
  const print = await printQuote(...args, "it", folder);
  const pdf = await openQuotePrintDownload(...args, print.id, folder);
  const bytes = await new Response(pdf!.body).blob();
  const post = async (op: string, turn = "", confirmation = "", id = print.id) => {
    const data = new FormData();
    if (op === "start" || !op) data.append("file", bytes, "copy.pdf");
    if (!op) {
      data.append("print", id);
      data.append("confirmPrint", id);
    }
    const response = await paperRoute(
      new NextRequest(`${BASE}/vendite/quotes/${q}/accept`, {
        method: "POST",
        body: data,
        headers: {
          origin: BASE,
          cookie: cookieOf(seller),
          "x-weft-review": op,
          "x-weft-turn": turn,
          "x-weft-confirm": confirmation,
          "x-weft-print": id,
        },
      }),
      { params: Promise.resolve({ id: q }) },
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    if (!op) {
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toContain("code=choose_print");
      return {};
    }
    return await response.json();
  };
  await post("");
  const first = await post("start");
  expect(first).toMatchObject({
    confirmed: 0,
    scan: print.sha256,
    left: expect.stringMatching(/^data:image/),
    right: expect.stringMatching(/^data:image/),
  });
  await expect(post("accept", first.turn, first.turn)).resolves.toMatchObject({
    code: "choose_print",
  });
  let step = first;
  for (let n = 1; n <= first.pages; n++) {
    step = await post("next", step.turn);
    expect(step.confirmed).toBe(n);
  }
  await expect(post("accept", step.turn)).resolves.toMatchObject({ code: "choose_print" });
  await expect(post("accept", step.turn, step.turn, randomUUID())).resolves.toMatchObject({
    code: "choose_print",
  });
  await expect(post("accept", step.turn, step.turn)).resolves.toMatchObject({ code: "accepted" });
  expect((await readOrder(...args))?.id).toBeNull();
});

it("shows and saves a proposal with taxes included and no category", async () => {
  await installOfficialPlugin(business, company, owner, "com.weft.tax-included");
  await selectRegime(business, company, owner, "included");
  try {
    await checkRegime(business, company, owner, "com.weft.tax-included");
    const proposal = await propose([shelf()]);
    expect(proposal.status, proposal.text).toBe("ok");
    const href = proposal.href ?? "";
    const html = await open(href);
    expect(html).toContain("Taxes included");
    expect(html).not.toContain("Tax category");
    const request = boxOf(href);
    as(seller);
    const shown = await showProposalAction(request);
    expect(viewOf(shown)).toMatchObject({
      categories: [],
      split: "Taxes included",
      total: "122.00 EUR",
    });
    await expect(saveProposalAction(saveOf(request, shown))).rejects.toMatchObject({
      digest: expect.stringContaining(`/vendite/quotes/${request.id}?code=proposed`),
    });
    const doc = await readQuoteDocument(business, company, seller, request.id);
    expect(doc?.totals).toEqual({ grossMinor: 12200n, payableMinor: 12200n });
    expect(doc?.lines[0]?.money).not.toHaveProperty("category");
  } finally {
    await selectRegime(business, company, owner, "it");
  }
});

it("opens the page of a proposal with fields of the card alone in its address", async () => {
  const before = await quotes();
  const { code, status, href = "", ...rest } = await propose([shelf(), shelf({}, "later")]);
  expect({ code, status, rest }).toEqual({ code: 200, status: "ok", rest: {} });
  const address = new URL(href, BASE);
  expect(address.pathname).toBe("/vendite/quotes/new");
  expect([...address.searchParams.keys()]).toEqual(["contact", "proposal", "lines"]);
  expect(JSON.parse(address.searchParams.get("lines") ?? "")).toEqual([
    shelf(),
    shelf({}, "later"),
  ]);
  for (const part of NAME.split(" ")) expect(decodeURIComponent(href)).not.toContain(part);
  // Every proposal has its own number, and none of them saves anything.
  expect((await propose([shelf()])).href).not.toContain(address.searchParams.get("proposal"));
  expect(await quotes()).toEqual(before);
});

it("says why a proposal does not open before any page does", async () => {
  const denied = await propose([shelf()], { person: reader });
  expect(denied).toEqual({
    code: 200,
    status: "refused",
    text: "You cannot create or change quotes for this contact. Nothing was saved.",
  });
  expect(await propose([shelf(), shelf({ model: "pine" })])).toEqual({
    code: 200,
    status: "refused",
    text: "The combination of line 2 has no price in the price list. Ask the owner to set one, or choose another.",
  });
  // A value that the card does not have is not written back to the person.
  const foreign = await propose([shelf({ model: NAME })]);
  expect(foreign).toMatchObject({ status: "refused" });
  expect(JSON.stringify(foreign)).not.toContain(NAME);

  for (const lines of [
    [],
    {},
    "workshop.shelf",
    Array(9).fill(shelf()),
    [{ ...shelf(), price: 1 }],
    [{ ...shelf(), kind: "workshop.other" }],
    [{ ...shelf(), kind: "toString" }],
    [shelf({ model: "x".repeat(4_000) })],
  ])
    expect(await propose(lines), JSON.stringify(lines).slice(0, 80)).toEqual({
      code: 400,
      status: "invalid",
    });
  expect(await propose([shelf()], { origin: "https://elsewhere.test" })).toEqual({
    code: 403,
    status: "session",
  });
  expect(await propose([shelf()], { digest: "0".repeat(64) })).toMatchObject({
    status: "plugin_updated",
  });
  expect(await propose([shelf()], { id: randomUUID() })).toMatchObject({
    status: "permission_lost",
  });
});

it("shows the proposed lines in the words of the card, and checks the address again", async () => {
  const { href = "" } = await propose([shelf(), shelf({}, "later")]);
  const page = await open(href);
  for (const text of [
    NAME,
    "Not saved yet",
    "Width (cm)",
    "Left · Finish",
    "To choose",
    "You can save it in a draft, but not accept it.",
    "Showroom prices · 122.00 EUR",
    "Total 244.00 EUR",
    "Net 200.00 EUR · VAT 44.00 EUR",
    "Save quote",
  ])
    expect(page, text).toContain(text);

  const other = (change: (query: URLSearchParams) => void) => {
    const url = new URL(href, BASE);
    change(url.searchParams);
    return open(url.pathname + url.search);
  };
  const invalid = "This proposal is not valid.";
  expect(await other((query) => query.delete("proposal"))).toContain(invalid);
  expect(await other((query) => query.set("lines", "[]"))).toContain(invalid);
  const forged = await other((query) =>
    query.set("lines", JSON.stringify([shelf({ model: "<b>gift</b>", price: 1 })])),
  );
  expect(forged).toContain("The combination of line 1 is not allowed.");
  expect(forged).not.toContain("gift");
  const refused = await open(href, reader);
  expect(refused).toContain("You cannot create or change quotes for this contact.");
  expect(refused).not.toContain(NAME);
  const strange = await other((query) => query.set("contact", randomUUID()));
  expect(strange).toContain("You cannot create or change quotes for this contact.");
});

it("saves a proposal once and puts the quote in the place of its address", async () => {
  const before = await quotes();
  const { href = "" } = await propose([shelf(), shelf({}, "later")]);
  const asked = boxOf(href);
  const request = {
    ...asked,
    lines: asked.lines.map((line, i) => (i === 0 ? { ...line, quantity: "3" } : line)),
  };
  as(seller);
  const shown = await showProposalAction(request);
  expect(viewOf(shown).total).toBe("488.00 EUR");
  const save = { ...saveOf(request, shown), title: "Front\u00a0entrance" };
  const place = `/vendite/quotes/${request.id}?code=proposed`;
  // Two saves at once, and later a third one on a page that never heard of the first two.
  const answers = await Promise.all(
    [saveProposalAction(save), saveProposalAction(save)].map((work) =>
      work.catch((error) => String(error.digest).split(";")[2]),
    ),
  );
  const quote = {
    href: `/vendite/quotes/${request.id}`,
    label: expect.stringMatching(/· Front entrance$/),
  };
  expect(answers).toHaveLength(2);
  expect(answers).toContain(place);
  expect(answers).toContainEqual({ used: { quote } });
  expect(await saveProposalAction(save)).toEqual({ used: { quote } });
  expect((await quotes()).filter((id) => !before.includes(id))).toEqual([request.id]);
  const saved = await readQuoteDocument(business, company, seller, request.id);
  expect(saved?.lines?.map(({ body, quantity }) => [body, quantity])).toEqual([
    ["Shelf Oak 80 cm; Left: Raw; Right: Oil", 3],
    ["Shelf Oak 80 cm; Left: Raw; Right: To choose", 1],
  ]);
  // The address of the proposal says where the lines are, with no box to save.
  const again = await open(href);
  expect(again).toContain("This proposal is saved already. It can be saved once.");
  expect(again).toMatch(new RegExp(`<a href="${quote.href}">[^<]+ · Front entrance</a>`));
  expect(again).not.toContain("<form");
  // The same identifier in capital letters is the same proposal.
  const capitals = href.replace(request.id, request.id.toUpperCase());
  expect(capitals).not.toBe(href);
  expect(await open(capitals)).toBe(again);
  // Who may read the quote keeps the link without the right to make quotes, and with Sales off.
  expect(await open(href, reader)).toContain(`<a href="${quote.href}">`);
  const admin = await db.connect("admin");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  // The plugins that need Sales go off with it, so all of them come back together.
  const turn = (state: string) => admin.query("update weft.plugins set state = $1", [state]);
  await turn("disabled");
  try {
    expect(await open(href)).toBe(again);
    expect(await open(href.replace(request.id, randomUUID()))).toContain("Sales is off");
  } finally {
    await turn("enabled");
  }

  as(reader);
  expect(await saveProposalAction({ ...save, id: randomUUID() })).toEqual({
    problem: "You cannot create or change quotes for this contact. Nothing was saved.",
  });
  as(seller);
  const other = randomUUID();
  expect(await saveProposalAction({ ...save, id: other, title: "En\u200btrance" })).toEqual({
    problem:
      "The title of the quote has a character that nobody can see. Nothing was saved. Type the title of the quote again by hand, without pasting it.",
  });
  expect(await quotes()).not.toContain(other);
  for (const quantity of ["0", "1.5", "10000", "", "1e3"])
    expect(
      await showProposalAction({ ...asked, lines: [{ ...save.lines[0], quantity } as never] }),
      quantity,
    ).toEqual({
      problem: "Check the numbers: a quantity from 1 to 9999, and discounts from 0 to 100.",
    });
});

it("shows the new summary when a price changes, and saves it only when asked again", async () => {
  const before = await quotes();
  const { href = "" } = await propose([shelf()]);
  const request = boxOf(href);
  as(seller);
  const shown = await showProposalAction(request);
  await priceShelf(24_400n);
  const changed = await saveProposalAction(saveOf(request, shown));
  if ("used" in changed) throw new Error("used");
  expect(changed.problem).toMatch(/^Something changed .* nothing was saved\./);
  expect(changed.view?.total).toBe("244.00 EUR");
  expect(await quotes()).toEqual(before);
  const again = saveOf(request, { view: changed.view as NonNullable<typeof changed.view> });
  expect(await sentTo(saveProposalAction(again))).toBe(
    `/vendite/quotes/${request.id}?code=proposed`,
  );
  expect((await quotes()).filter((id) => !before.includes(id))).toEqual([request.id]);
});

it("adds a proposal to a draft of the same contact, once", async () => {
  const draft = await createQuote(business, company, seller, contact, "Hall");
  const { href = "" } = await propose([shelf(), shelf()]);
  expect(await open(href)).toContain("Hall</option>");
  const request = boxOf(href, { quoteId: draft });
  as(seller);
  const save = saveOf(request, await showProposalAction(request));
  expect(await sentTo(saveProposalAction(save))).toBe(`/vendite/quotes/${draft}?code=proposed`);
  expect(await saveProposalAction(save)).toMatchObject({
    used: { quote: { href: `/vendite/quotes/${draft}` } },
  });
  const saved = await readQuoteDocument(business, company, seller, draft);
  expect(saved?.lines).toHaveLength(2);
  expect(await quotes()).not.toContain(request.id);
});

it("shows the total of the whole draft, and no draft that the customer already has", async () => {
  await changeQuoteRule(business, company, owner, "after_tax");
  const draft = await createQuote(business, company, seller, contact, "Stairs", null, 5_000);
  const first = boxOf((await propose([shelf()])).href ?? "", { quoteId: draft });
  as(seller);
  await sentTo(saveProposalAction(saveOf(first, await showProposalAction(first))));

  const { href = "" } = await propose([shelf()]);
  const request = boxOf(href, { quoteId: draft });
  as(seller);
  const shown = await showProposalAction(request);
  // The final discount of 50% belongs to the whole quote and not to the lines alone.
  expect(viewOf(shown)).toMatchObject({
    total: "122.00 EUR",
    draft: { before: "61.00 EUR", lines: "122.00 EUR" },
  });

  const page = await open(href);
  expect(page).toContain("Stairs</option>");
  expect(page).not.toContain("are not in the list");
  // The lines are a form that is filled in already: the page names no plugin that vouches for them.
  expect(page).toContain("Lines to save");
  expect(page).not.toMatch(/configurator|plugin/i);

  const startSigning = async (value: string) => {
    const client = await db.connect("admin");
    try {
      await client.query("select set_config('weft.company_id',$1,false)", [company]);
      await client.query(
        `insert into weft.quote_signing_requests(company_id,id,quote_id,revision,number,document,document_digest,
           locale,consent_text,text_digest,signer_id,signer_name,adult_confirmed_by,channel_id,phone_key,
           phone_country,phone_last4,salesperson,token_hash,expires_at)
         values ($1,gen_random_uuid(),$2,1,'1','{}',sha256('a'),'it','a',sha256('a'),$3,'Anna',$4,gen_random_uuid(),
           sha256('a'),'IT','2233',$4,sha256('b'),clock_timestamp()+interval '1 minute')`,
        [company, value, contact, seller.id],
      );
    } finally {
      await client.end();
    }
  };
  await startSigning(draft);
  const problem = expect.stringMatching(
    /^The customer already has this quote, so nothing was added/,
  );
  expect(await saveProposalAction(saveOf(request, shown))).toEqual({ problem });
  expect(await showProposalAction(request)).toEqual({ problem });
  const later = await open(href);
  expect(later).not.toContain("Stairs</option>");
  expect(later).toContain("Drafts that the customer already has are not in the list.");
});

it("opens the quote of a key that is saved, and a new proposal when it is not", async () => {
  const named = { key: randomUUID(), open: false };
  const { href = "", ...first } = await propose([shelf()], { named });
  expect(first).toEqual({ code: 200, status: "ok" });
  expect(new URL(href, BASE).pathname).toBe("/vendite/quotes/new");
  // Not saved: the same proposal again, for another person too and in any letters.
  expect((await propose([shelf()], { named })).href, "twice").toBe(href);
  const capitals = { ...named, key: named.key.toUpperCase() };
  expect((await propose([shelf()], { named: capitals, person: owner })).href, "capitals").toBe(
    href,
  );
  expect((await propose([shelf()])).href, "no key").not.toBe(href);

  const request = boxOf(href);
  as(seller);
  await sentTo(saveProposalAction(saveOf(request, await showProposalAction(request))));
  const quote = { code: 200, status: "ok", href: `/vendite/quotes/${request.id}` };
  expect(await propose([shelf()], { named }), "same").toEqual(quote);
  expect(await propose([shelf({}, "raw")], { named }), "different").toEqual({
    code: 200,
    status: "different",
  });
  const opens = { ...named, open: true };
  expect(await propose([shelf({}, "raw")], { named: opens }), "opened").toEqual(quote);
  // The price is gone, and the quote is still there to open.
  const pine = shelf({ model: "pine" });
  expect(await propose([pine], { named: opens }), "without a price").toEqual(quote);
  // This person reads the titles of the quotes and not their lines.
  for (const each of [named, opens])
    expect(await propose([shelf()], { named: each, person: reader }), "exists").toEqual({
      code: 200,
      status: "exists",
    });
  await cancelQuote(business, company, seller, request.id);
  const next = (await propose([shelf()], { named })).href ?? "";
  expect(new URL(next, BASE).pathname, "cancelled").toBe("/vendite/quotes/new");
  expect(next).not.toBe(href);
});

/** Signs a quote with a sheet and makes its order. */
async function ordered(quote: string) {
  await acceptQuoteFixture(
    db.pool(RUNTIME_ROLE),
    business,
    company,
    seller,
    quote,
    (async function* () {
      yield Buffer.from(
        '--s\r\nContent-Disposition: form-data; name="file"; filename="s.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\n%%EOF\r\n--s--\r\n',
      );
    })(),
    "multipart/form-data; boundary=s",
    folder,
  );
  return createOrder(business, company, seller, quote);
}
async function cancelled(quote: string) {
  const asked = await readOrderCancellation(business, company, seller, quote);
  await cancelOrder(business, company, seller, quote, {
    seen: asked?.seen as string,
    reason: "Ha cambiato idea",
  });
}

it("opens a new quote with the same key when the order was cancelled", async () => {
  const named = { key: randomUUID(), open: false };
  const { href = "" } = await propose([shelf()], { named });
  const request = boxOf(href);
  as(seller);
  await sentTo(saveProposalAction(saveOf(request, await showProposalAction(request))));
  const order = await ordered(request.id);
  const quote = `/vendite/quotes/${request.id}`;
  expect((await propose([shelf()], { named })).href, "in force").toBe(quote);
  await cancelled(request.id);
  const before = [
    await readQuoteDocument(business, company, seller, request.id),
    await readOrder(business, company, seller, request.id, order),
  ];
  const next = (await propose([shelf()], { named })).href ?? "";
  expect(new URL(next, BASE).pathname, "a new proposal").toBe("/vendite/quotes/new");
  // The first use of the key was another request, so the new quote is another one.
  const again = boxOf(next);
  expect(again.id).not.toBe(request.id);
  as(seller);
  expect(
    await sentTo(saveProposalAction(saveOf(again, await showProposalAction(again)))),
    "a new draft",
  ).toBe(`/vendite/quotes/${again.id}?code=proposed`);
  const rows = await listQuotes(business, company, seller, contact);
  expect(rows.find((row) => row.id === again.id)).toMatchObject({ status: "draft" });
  expect(rows.find((row) => row.id === request.id)).toMatchObject({
    status: "accepted",
    orderCancelled: true,
  });
  expect(
    [
      await readQuoteDocument(business, company, seller, request.id),
      await readOrder(business, company, seller, request.id, order),
    ],
    "the cancelled ones stay as they are",
  ).toEqual(before);
  expect((await propose([shelf()], { named })).href, "the key is of the new one").toBe(
    `/vendite/quotes/${again.id}`,
  );
});

it("refuses a key in any other form, and says that it cannot answer without its function", async () => {
  const key = randomUUID();
  for (const named of [
    { key },
    { key, open: 1 },
    { key: 1, open: false },
    { key: "", open: false },
    { key: `${key}0`, open: false },
    { key: "00000000-0000-0000-0000-000000000000", open: false },
    { key, open: false, contactId: contact },
    { open: true },
  ])
    expect(await propose([shelf()], { named }), JSON.stringify(named)).toEqual({
      code: 400,
      status: "invalid",
    });

  /** What the page tells the screen when it opens. */
  const told = async () => {
    const page = await screenRoute(
      new Request(`${BASE}/contacts/${contact}/screens/${PLUGIN}/shelf`, {
        headers: { cookie: cookieOf(seller) },
      }),
      { params: Promise.resolve({ id: contact, pluginId: PLUGIN, screen: "shelf" }) },
    );
    return /"proposalKeys":(true|false)/.exec(await page.text())?.[1];
  };
  expect(await told()).toBe("true");
  const admin = await db.connect("admin");
  const name = "weft.quote_proposal_key(uuid,uuid,uuid[],jsonb)";
  await admin.query(`alter function ${name} rename to quote_proposal_away`);
  try {
    expect(await told()).toBe("false");
    expect(await propose([shelf()], { named: { key, open: false } })).toEqual({
      code: 503,
      status: "unavailable",
      text: expect.any(String),
    });
    expect(await propose([shelf()])).toMatchObject({ status: "ok" });
  } finally {
    await admin.query(
      "alter function weft.quote_proposal_away(uuid,uuid,uuid[],jsonb) rename to quote_proposal_key",
    );
  }
});

it("saves delivery days only for the owner and clears them only with a blank field", async () => {
  const save = async (person: PersonActor, ...values: string[]) => {
    as(person);
    const form = new FormData();
    for (const value of values) form.append("days", value);
    return sentTo(changeDeliveryDaysAction(form));
  };
  expect(await save(owner, "12")).toContain("code=delivery_saved");
  for (const fields of [[], ["1", "2"], ["0"], ["366"], ["2.5"], ["1e2"], [" "]]) {
    expect(await save(owner, ...fields)).toContain("code=delivery_invalid");
  }
  expect(await save(seller, "")).toContain("code=denied");
  expect(await deliveryDays(business, company, owner)).toEqual({ days: 12 });
  expect(await save(owner, "")).toContain("code=delivery_saved");
  expect(await deliveryDays(business, company, owner)).toEqual({ days: null });
});

it("shows a part open for production before the signature, and completes it on the order", async () => {
  // The owner approves a signed update: "to choose" does not stop the signature any more.
  const files = withShelf(WORKSHOP, workshopFiles(WORKSHOP));
  const manifest = JSON.parse(files["manifest.json"]);
  manifest.version = "9.0.0";
  manifest.data.adds.lineKinds[0].check.rows[1].is = "production";
  const update = await installPackage({ ...files, "manifest.json": JSON.stringify(manifest) });
  expect(update.answer).toEqual({ answer: "upgraded" });
  const page = async (quote: string, query: Record<string, string> = {}, person = seller) => {
    as(person);
    return renderToStaticMarkup(
      await QuotePage({
        params: Promise.resolve({ id: quote }),
        searchParams: Promise.resolve(query),
      }),
    );
  };
  const { href = "" } = await propose([shelf({}, "later")], { digest: update.digest });
  const request = boxOf(href);
  as(seller);
  const shown = await showProposalAction(request);
  expect(viewOf(shown).lines[0]).toMatchObject({ open: false, waiting: ["Right"] });
  await sentTo(saveProposalAction(saveOf(request, shown)));
  const quote = request.id;
  const draft = await page(quote);
  expect(draft).toContain("Right: To choose · to complete");
  expect(draft, "notice").toContain('data-production-notice=""');
  // A refused text is marked in its own form, with the reason under it.
  const wrong = async (query: Record<string, string>) =>
    [
      ...(await page(quote, query)).matchAll(
        /<input([^>]*aria-invalid="true"[^>]*)><p class="form__error"[^>]*>([^<]+)</g,
      ),
    ].map(([, input, text]) => `${input?.match(/ name="(\w+)"/)?.[1]}: ${text}`);
  const unseen = "It has a character that nobody can see. Type it by hand, without pasting it.";
  expect(await wrong({})).toEqual([]);
  expect(await wrong({ code: "invisible_line" })).toEqual([`body: ${unseen}`]);
  const [line] = (await readQuoteDocument(business, company, seller, quote))?.lines ?? [];
  expect(await wrong({ code: "invisible_discount", at: line?.id ?? "" })).toEqual([
    `discount: ${unseen}`,
  ]);
  expect(await wrong({ code: "invisible_pay", at: "document" })).toEqual([`pay: ${unseen}`]);
  expect(await wrong({ code: "price_text" })).toEqual([
    "body: A free line takes only simple emoji.",
  ]);
  const name = "s";
  await acceptQuoteFixture(
    db.pool(RUNTIME_ROLE),
    business,
    company,
    seller,
    quote,
    (async function* () {
      yield Buffer.from(
        `--${name}\r\nContent-Disposition: form-data; name="file"; filename="s.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\n%%EOF\r\n--${name}--\r\n`,
      );
    })(),
    `multipart/form-data; boundary=${name}`,
    folder,
  );
  await changeDeliveryDays(business, company, owner, 14);
  const order = await createOrder(business, company, seller, quote);
  await changeDeliveryDays(business, company, owner, null);
  const open = await page(quote, { order });
  expect(open).toContain("Days allowed: 14");
  expect(await page(quote, { order }, reader), "titles only").not.toContain("data-delivery");
  expect(open).toContain('data-production-part="right"');
  expect(open, "not a signature").toContain("not a signature");
  // Only the choices that the card allows, and not the open one.
  const form = open.slice(open.indexOf('data-production-part="right"'));
  expect(form).toContain('<option value="raw">');
  expect(form).not.toContain('<option value="later">');
  // Who only reads the order sees what is missing, and no form.
  const read = await readOrderProduction(business, company, seller, quote);
  const fields = {
    quote,
    order,
    line: read?.waiting[0]?.line ?? "",
    part: "right",
    "field.finish": "oil",
    confirmedBy: "Zelda\u00a0Conferma",
    via: "phone",
    on: read?.window?.to ?? "",
  };
  const send = async (change: Record<string, string> = {}, person = seller) => {
    as(person);
    const data = new FormData();
    for (const [key, value] of Object.entries({ ...fields, ...change })) data.set(key, value);
    const to = await completeOrderPartAction(data).then(
      () => "",
      (error) => String(error.digest).split(";")[2],
    );
    return new URL(to ?? "", BASE).searchParams;
  };
  expect((await send({ "field.finish": "later" })).get("code"), "open").toBe("part_refused");
  expect((await send({ on: "2020-01-01" })).get("code"), "date").toBe("line_confirmation_date");
  expect((await send({ confirmedBy: "" })).get("code"), "name").toBe("order_invalid");
  expect((await send({}, reader)).get("code"), "reader").toBe("order_denied");
  const done = await send();
  expect(done.get("code")).toBe("part_completed");
  const next = done.get("order") as string;
  // The second person had the first page, and goes on from the order of now.
  const late = await send({ "field.finish": "raw" });
  expect(Object.fromEntries(late), "late").toMatchObject({
    code: "line_order_changed",
    order: next,
  });
  const filled = await page(quote, { order: next, code: "part_completed" });
  expect(filled).toContain("Delivery due by");
  expect(await page(quote, { order: next }, reader), "titles only").not.toContain("data-delivery");
  expect(await page(quote)).not.toContain("data-delivery");
  expect(filled).toContain("Right: Oil");
  expect(filled).toContain("Confirmed by Zelda Conferma · By phone");
  expect(filled, "no form").not.toContain("data-production-part");
  // The signed quote has the words that the customer signed.
  expect(await page(quote), "signed").toContain("Right: To choose · to complete");
  const older = await page(quote, { order });
  expect(older).toContain("Days allowed: 14");
  expect(older, "the older revision").toContain("Right: To choose · to complete");
});

it("fills in the completion of the saved line for a second choice with the same key", async () => {
  const files = withShelf(WORKSHOP, workshopFiles(WORKSHOP));
  const manifest = JSON.parse(files["manifest.json"]);
  manifest.version = "9.1.0";
  manifest.data.adds.lineKinds[0].check.rows[1].is = "production";
  const { answer, digest } = await installPackage({
    ...files,
    "manifest.json": JSON.stringify(manifest),
  });
  expect(answer).toEqual({ answer: "upgraded" });
  const page = async (address: string) => {
    const url = new URL(address, BASE);
    as(seller);
    return renderToStaticMarkup(
      await QuotePage({
        params: Promise.resolve({ id: url.pathname.split("/").at(-1) as string }),
        searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
      }),
    );
  };
  const start = async () => {
    const key = randomUUID();
    const press = (left: string, right: string, person = seller) =>
      propose(
        [
          shelf({
            parts: [
              { part: "left", finish: left },
              { part: "right", finish: right },
            ],
          }),
        ],
        { digest, person, named: { key, open: false } },
      );
    const { href = "" } = await press("later", "later");
    const request = boxOf(href);
    as(seller);
    await sentTo(saveProposalAction(saveOf(request, await showProposalAction(request))));
    return { quote: request.id, press };
  };
  /** The form of a part, as the page made it. */
  const formOf = (html: string, part: string) => {
    const from = html.indexOf(`data-production-part="${part}"`);
    const form = from < 0 ? "" : html.slice(from, html.indexOf("</form>", from));
    const fields = new FormData();
    for (const [tag] of form.matchAll(/<input[^>]*>/g)) {
      const name = /name="([^"]*)"/.exec(tag)?.[1];
      const value = /value="([^"]*)"/.exec(tag)?.[1] ?? "";
      if (name) fields.set(name, value.replaceAll("&quot;", '"'));
    }
    for (const [, name, options] of form.matchAll(
      /<select[^>]*name="([^"]*)"[^>]*>(.*?)<\/select>/g,
    ))
      fields.set(
        name as string,
        /<option[^>]*value="([^"]*)" selected=""/.exec(options as string)?.[1] ?? "",
      );
    return fields;
  };
  const send = async (action: (form: FormData) => Promise<void>, form: FormData) => {
    as(seller);
    return action(form).then(
      () => "",
      (error) => String(error.digest).split(";")[2] as string,
    );
  };

  // On the draft: the form has the choice, and saves it with one press.
  const { quote, press } = await start();
  const opened = await press("raw", "oil");
  expect(opened, "draft").toMatchObject({ code: 200, status: "completion" });
  expect(await press("raw", "oil"), "a second press").toEqual(opened);
  expect(await press("raw", "oil", reader), "a reader").toEqual({ code: 200, status: "exists" });
  const first = await page(opened.href ?? "");
  expect(first, "says where it comes from").toContain("The choice made on the plugin screen");
  expect(first, "nothing is saved").toContain("Left: To choose · to complete");
  expect(formOf(first, "right").get("field.finish")).toBe("oil");
  expect(await page(`/vendite/quotes/${quote}`), "no form alone").not.toContain(
    "data-production-part",
  );
  const next = await send(completeDraftPartAction, formOf(first, "left"));
  expect(next).toContain("code=part_filled");
  const second = await page(next);
  expect(second).toContain("Left: Raw; Right: To choose · to complete");
  expect(formOf(second, "right").get("field.finish"), "still filled in").toBe("oil");
  expect(await send(completeDraftPartAction, formOf(first, "left")), "twice").toContain(
    "code=line_quote_changed",
  );
  expect((await press("oil", "oil")).status, "a closed part").toBe("different");
  // An address that somebody wrote offers only what the card has.
  const choice = JSON.parse(formOf(second, "right").get("fill") as string)[0];
  const forged = JSON.stringify([{ ...choice, values: { finish: "<b>" } }]);
  const html = await page(`/vendite/quotes/${quote}?fill=${encodeURIComponent(forged)}`);
  expect(formOf(html, "right").get("field.finish")).toBe("");

  // On the order: the note of the customer is still to write.
  const signed = await start();
  await acceptQuoteFixture(
    db.pool(RUNTIME_ROLE),
    business,
    company,
    seller,
    signed.quote,
    (async function* () {
      yield Buffer.from(
        '--s\r\nContent-Disposition: form-data; name="file"; filename="s.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\n%%EOF\r\n--s--\r\n',
      );
    })(),
    "multipart/form-data; boundary=s",
    folder,
  );
  const order = await createOrder(business, company, seller, signed.quote);
  const answered = await signed.press("raw", "oil");
  expect(answered.status).toBe("completion");
  expect(answered.href).toContain(`order=${order}`);
  const onOrder = await page(answered.href ?? "");
  const form = formOf(onOrder, "left");
  expect([form.get("field.finish"), form.get("confirmedBy"), form.get("via")]).toEqual([
    "raw",
    "",
    "",
  ]);
  expect(await send(completeOrderPartAction, form), "without a note").toContain(
    "code=order_invalid",
  );
  form.set("confirmedBy", "Zelda Conferma");
  form.set("via", "phone");
  const done = await send(completeOrderPartAction, form);
  expect(done).toContain("code=part_completed");
  expect(formOf(await page(done), "right").get("field.finish"), "the other part").toBe("oil");
  expect(await send(completeOrderPartAction, form), "the order changed").toContain(
    "code=line_order_changed",
  );

  // The right part is still to do. The cancellation ends it, and the key makes a new quote.
  expect((await signed.press("raw", "oil")).status, "still to do").toBe("completion");
  await cancelled(signed.quote);
  const before = await readQuoteDocument(business, company, seller, signed.quote);
  const fresh = await signed.press("raw", "oil");
  expect(fresh, "a new proposal").toMatchObject({ code: 200, status: "ok" });
  const request = boxOf(fresh.href ?? "");
  as(seller);
  expect(await sentTo(saveProposalAction(saveOf(request, await showProposalAction(request))))).toBe(
    `/vendite/quotes/${request.id}?code=proposed`,
  );
  expect(request.id).not.toBe(signed.quote);
  expect(await readQuoteDocument(business, company, seller, signed.quote), "untouched").toEqual(
    before,
  );
});

it("reports only a custom size refusal code to the screen and saves the real size", async () => {
  const files = withShelf(WORKSHOP, workshopFiles(WORKSHOP));
  const manifest = JSON.parse(files["manifest.json"]);
  manifest.version = "9.2.0";
  manifest.data.adds.lineKinds[0].check.customSize = {
    group: "shelves",
    baseItem: {
      width: {
        ranges: [
          { min: 60, max: 80 },
          { min: 90, max: 120 },
        ],
        ceil: [80, 100],
        cap: 100,
      },
    },
  };
  const { answer, digest } = await installPackage({
    ...files,
    "manifest.json": JSON.stringify(manifest),
  });
  expect(answer).toEqual({ answer: "upgraded" });
  const ask = (width: number) => propose([shelf({ width })], { digest });
  expect(await ask(121)).toMatchObject({ status: "refused", reason: "size_outside" });
  expect(await ask(85)).toMatchObject({ status: "refused", reason: "size_outside" });
  expect(await ask(95)).toMatchObject({ status: "refused", reason: "standard_missing" });
  expect(await ask(78)).toMatchObject({ status: "refused", reason: "surcharge_missing" });
  await setSurcharge(business, company, owner, {
    priceListId: list,
    group: "shelves",
    name: "Shelves",
    bps: 2000,
  });
  const proposal = await ask(78);
  expect(proposal.status).toBe("ok");
  const request = boxOf(proposal.href ?? "");
  const shown = await showProposalAction(request);
  expect(viewOf(shown).lines[0]?.seen?.text).toContain("custom size 78");
  expect(await sentTo(saveProposalAction(saveOf(request, shown)))).toBe(
    `/vendite/quotes/${request.id}?code=proposed`,
  );
  expect(
    (await readQuoteDocument(business, company, seller, request.id))?.lines[0]?.body,
  ).toContain("custom size 78");
});
