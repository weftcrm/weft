// SPDX-License-Identifier: AGPL-3.0-only
// The two files that the owner downloads for a person, from the links of the contact page to the
// records of a real database: also one that is one migration older. The people are fictional.
import { randomUUID } from "node:crypto";
import {
  BUSINESS_ROLE,
  createContact,
  createOwner,
  createSite,
  installPlugin,
  issueInstallCode,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  withCompany,
} from "@weft/core";
import { loadShippedMigrations, migrate } from "@weft/core/admin";
import {
  createTestDatabase,
  openFullSession,
  sampleConsentCard,
  type TestDatabase,
} from "@weft/core/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import ContactPage from "../../app/contacts/[id]/page";
import { GET } from "../../app/records/export/route";
import { closeBusinessPool } from "../../lib/database";
import { resetFakeRequest } from "../fake-request";

const signedIn = vi.hoisted(() => ({ person: undefined as unknown }));
vi.mock("next/headers", () => import("../fake-request"));
vi.mock("../../app/contacts/read", async (original) => ({
  ...(await original<typeof import("../../app/contacts/read")>()),
  viewer: async () => signedIn.person,
}));

const saved = {
  WEFT_BUSINESS_DATABASE_URL: process.env.WEFT_BUSINESS_DATABASE_URL,
  WEFT_COMPANY_ID: process.env.WEFT_COMPANY_ID,
};
let database: TestDatabase | undefined;

afterEach(async () => {
  await closeBusinessPool();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await database?.drop();
  database = undefined;
});

const said = (en: string, it: string) => ({ en, it });
const FITTING = "rugs.fitting";
const NOTE = "rugs.note";
const card = () => {
  const { data, ...rest } = sampleConsentCard();
  return JSON.stringify({
    ...rest,
    id: "com.example.rugs",
    data: {
      ...data,
      adds: {
        ...data.adds,
        recordTypes: [NOTE],
        companyRecordTypes: [...data.adds.companyRecordTypes, FITTING],
      },
      personExport: {
        version: 1,
        records: [
          {
            resource: FITTING,
            title: said("Rug fitting", "Prova del tappeto"),
            owner: "client",
            fields: [
              { path: "at", name: said("Date", "Data"), kind: "date" },
              {
                path: "room",
                name: said("Room", "Stanza"),
                values: { living: said("Living room", "Soggiorno") },
              },
              { path: "width", name: said("Width", "Larghezza"), unit: "cm" },
              { path: "wish", name: said("Wish", "Desiderio") },
              { path: "seen", name: said("Seen", "Visto"), kind: "date" },
              { path: "partnerWish", name: said("Wish", "Desiderio"), owner: "partner" },
              { path: "trials[].rug", name: said("Rug tried", "Tappeto provato") },
              { path: "trials[].vote", name: said("Vote", "Voto"), unit: "/10" },
            ],
            withheld: [
              { path: "client", as: "technical" },
              { path: "partner", as: "technical" },
              { path: "seller", as: "staff" },
              {
                path: "score",
                as: "company",
                name: said("Order in the shop", "Ordine in negozio"),
                why: said(
                  "It sorts the rugs of the shop and does not describe the person.",
                  "Ordina i tappeti del negozio e non descrive la persona.",
                ),
              },
            ],
            kept: said("The guarantee lasts two years.", "La garanzia dura due anni."),
          },
        ],
      },
    },
  });
};

/** Anna and Bruno tried rugs together, and a note of Anna is of a type that the card forgot. */
async function shop(before?: RegExp) {
  database = await createTestDatabase({ migrate: false });
  const shipped = await loadShippedMigrations();
  const end = before === undefined ? shipped.length : shipped.findIndex((m) => before.test(m.name));
  expect(end).toBeGreaterThan(0);
  await migrate(await database.connect(MIGRATOR_ROLE), shipped.slice(0, end));
  const company = randomUUID();
  const runtime = database.pool(RUNTIME_ROLE);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const id = await createOwner(
    runtime,
    company,
    { code: await issueInstallCode(runtime, company), name: "Marco", email: "marco@example.test" },
    async () => "hash-of-the-fixture-password",
  );
  const owner = {
    kind: "user" as const,
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
  signedIn.person = owner;
  const business = database.pool(BUSINESS_ROLE);
  const siteId = await createSite(business, company, owner, "Milano");
  const [anna, bruno] = await Promise.all(
    ["Anna Esempio", "Bruno Prova"].map((name) =>
      createContact(business, company, owner, { kind: "person", name, siteId }),
    ),
  );
  if (!anna || !bruno) throw new Error("missing contacts");
  expect(await installPlugin(business, company, owner, card())).toEqual({ answer: "installed" });
  const admin = await database.connect("admin");
  await admin.query("select set_config('weft.company_id',$1,false)", [company]);
  await admin.query("update weft.companies set time_zone='America/New_York' where id=$1", [
    company,
  ]);
  await admin.query(
    `with r as (insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
       select $1,id,$2,'fitting-1','Anna and Bruno',$3 from weft.plugins returning id)
     insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
       select $1,'plugin',r.id,s,'plugin','restricted',true from r,unnest($4::uuid[]) s`,
    [
      company,
      FITTING,
      JSON.stringify({
        client: anna,
        partner: bruno,
        seller: "Seller 7",
        at: "2026-12-02",
        room: "living",
        width: 160.5,
        wish: "Soft, for the winter",
        seen: "2026-12-03T04:59:00Z",
        partnerWish: "Something blue",
        score: 41,
        trials: [
          { rug: "Red wool", vote: 9 },
          { rug: "Grey cotton", vote: 6 },
        ],
      }),
      [anna, bruno],
    ],
  );
  await admin.query(
    `insert into weft.plugin_data(company_id,plugin,resource,record_key,label,value,contact_id)
     select $1,id,$2,'note-1','A note','{"text":"FORGOTTEN"}',$3 from weft.plugins`,
    [company, NOTE, anna],
  );
  process.env.WEFT_BUSINESS_DATABASE_URL = database.urlFor(BUSINESS_ROLE);
  process.env.WEFT_COMPANY_ID = company;
  return { anna, bruno };
}

/** The page of the contact, and the file behind each of its links. */
async function download(subject: string, locale: "en" | "it") {
  resetFakeRequest({ cookie: locale });
  const page = renderToStaticMarkup(
    await ContactPage({
      params: Promise.resolve({ id: subject }),
      searchParams: Promise.resolve({ rights: "check" }),
    }),
  );
  const files = [];
  for (const [, link] of page.matchAll(/href="(\/records\/export[^"]*)"/g)) {
    const address = new URL(String(link).replaceAll("&amp;", "&"), "http://weft.test");
    const response = await GET(new Request(address, { headers: { "accept-language": locale } }));
    expect(response.status).toBe(200);
    files.push(await response.text());
  }
  expect(files).toHaveLength(2);
  const [json = "", text = ""] = files;
  return { page, json, text };
}

it("gives each person of a shared record a file with their part only", async () => {
  const { anna, bruno } = await shop();
  const hers = await download(anna, "it");
  expect(hers.page).toContain("Scarica la copia leggibile");
  for (const words of [
    "Anna Esempio",
    "  1. Data: 2 dicembre 2026",
    "     Stanza: Soggiorno",
    "     Larghezza: 160,5 cm",
    "     Desiderio: Soft, for the winter",
    // In the zone of the company, wherever the server is.
    "     Visto: 2 dicembre 2026 alle ore 23:59 GMT-5",
    "  2. Tappeto provato: Red wool",
    "     Voto: 9 /10",
    "  Non incluso: Ordine in negozio. Ordina i tappeti del negozio e non descrive la persona.",
    "Da verificare: Record di tipo rugs.note del plugin com.example.rugs.",
    "La richiesta è in verifica",
  ])
    expect(hers.text).toContain(words);
  expect(JSON.parse(hers.json)).toMatchObject({
    review: true,
    data: { plugins: [{ title: "Prova del tappeto" }, { records: [] }] },
  });
  expect(hers.json).not.toContain("timeZone");
  for (const file of [hers.text, hers.json])
    for (const other of ["Bruno", "Something blue", bruno, "Seller 7", "FORGOTTEN", "fitting-1"])
      expect(file).not.toContain(other);
  const his = await download(bruno, "en");
  expect(his.text).toContain("  Wish: Something blue");
  expect(JSON.parse(his.json).review).toBe(false);
  for (const file of [his.text, his.json])
    for (const other of ["Anna", "Soft", anna, "160", "wool", "Order in the shop", "Seller 7"])
      expect(file).not.toContain(other);
}, 60_000);

it("says on a database one migration older that the records are not included", async () => {
  const { anna } = await shop(/_person_export$/);
  const { json, text } = await download(anna, "en");
  for (const file of [text, json])
    expect(file).toContain("The records of the plugins and who had the contact are not included");
  expect(JSON.parse(json)).toMatchObject({ review: true, data: { plugins: null } });
}, 60_000);
