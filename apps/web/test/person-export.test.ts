// SPDX-License-Identifier: AGPL-3.0-only
// The records of the plugins in the files that a person receives. Synthetic data only.
import type { ExportedPluginType } from "@weft/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const rights = vi.hoisted(() => vi.fn());
vi.mock("../lib/history", () => ({ historyContext: () => ({ pool: {}, companyId: "company" }) }));
vi.mock("../app/contacts/read", () => ({ viewer: async () => ({}) }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  personRights: rights,
}));

import { GET } from "../app/records/export/route";
import en from "../i18n/messages/en.json";
import it_ from "../i18n/messages/it.json";

const said = (en: string, it: string) => ({ en, it });
const fitting = {
  plugin: "com.example.rugs",
  type: "rugs.fitting",
  check: true,
  entry: {
    resource: "rugs.fitting",
    title: said("Rug fitting", "Prova del tappeto"),
    owner: "client",
    fields: [
      { path: "day", name: said("Day", "Giorno"), kind: "date" },
      { path: "at", name: said("Hour", "Ora"), kind: "date" },
      { path: "room", name: said("Room", "Stanza"), values: { a: said("Hall", "Ingresso") } },
      { path: "width", name: said("Width", "Larghezza"), unit: "cm" },
      { path: "bought", name: said("Bought", "Comprato") },
      { path: "note", name: said("Note", "Nota") },
      { path: "trials[].seconds", name: said("Seconds", "Secondi") },
    ],
    withheld: [
      { path: "client", as: "technical" },
      { path: "operator", as: "staff" },
      {
        path: "score",
        as: "company",
        name: said("Score", "Punteggio"),
        why: said("It sorts the rugs.", "Ordina i tappeti."),
      },
      {
        path: "margin",
        as: "company",
        name: said("Margin", "Margine"),
        why: said("Not here.", "Non qui."),
      },
    ],
    kept: said("The guarantee.", "La garanzia."),
  },
  records: [
    {
      company: [2],
      groups: [
        [
          { f: 0, v: "2026-12-02" },
          { f: 1, v: "2026-12-02T10:15:00+01:00" },
          { f: 2, v: "a" },
          { f: 3, v: 160.5 },
          { f: 4, v: false },
          { f: 5, v: "Soft\nWidth: 9 cm" },
        ],
        [{ f: 6, v: 12 }],
        [{ f: 6, v: 9 }],
      ],
    },
    { company: [], groups: [] },
  ],
} satisfies ExportedPluginType;
const unknown = {
  plugin: "com.example.rugs",
  type: "rugs.note",
  check: true,
  entry: null,
  records: [],
} satisfies ExportedPluginType;

async function get(language: string, format = "") {
  const response = await GET(
    new Request(
      `https://crm.example.test/records/export?subject=00000000-0000-4000-8000-000000000001${format}`,
      { headers: { "accept-language": language } },
    ),
  );
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response;
}
const personalDocuments = [
  {
    title: "Rug plan",
    created: "2026-11-01T09:00:00Z",
    bytes: "Qk9EWQ==",
    linkExpires: "2026-12-31T09:00:00Z",
    history: [
      { event: "created", at: "2026-11-01T09:00:00Z" },
      { event: "print_asked", at: "2026-11-02T09:00:00Z" },
      { event: "link_made", at: "2026-11-03T09:00:00Z" },
      { event: "link_closed", at: "2026-11-04T09:00:00Z" },
      { event: "link_renewed", at: "2026-12-01T09:00:00Z" },
      { event: "a_later_event", at: "2026-12-01T09:00:00Z" },
    ],
  },
  { status: "being_checked" },
];
const holders = [
  { at: "2026-10-01T09:00:00Z", taken: false, from: "Giulia", to: "Marco" },
  { at: "2026-10-05T09:00:00Z", taken: true, from: null, to: "Paola" },
];
const answer = (plugins: ExportedPluginType[] | null, review = true, held: object = { holders }) =>
  rights.mockImplementation(async () =>
    structuredClone({
      review,
      timeZone: "Europe/Rome",
      data: { contact: { name: "Anna" }, plugins, personalDocuments, ...held },
    }),
  );

describe("the plugin records in the export of a person", () => {
  beforeEach(() => answer([fitting, unknown]));

  it("says when the description that Weft keeps is damaged", async () => {
    answer([{ ...unknown, damaged: true }]);
    const text = await (await get("en", "&format=txt")).text();
    const title = en["rights.copy.unnamed"]
      .replace("{type}", unknown.type)
      .replace("{plugin}", unknown.plugin);
    expect(text).toContain(en["rights.copy.damaged"].replace("{title}", title));
    expect(text).not.toContain(en["rights.copy.check"].replace("{title}", title));
  });

  it("writes them in the words of the card and the language of the page", async () => {
    const response = await get("it", "&format=txt");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("content-disposition")).toContain("personal-data.txt");
    const text = await response.text();
    expect(text.split("\n").slice(0, 2)).toEqual([it_["rights.copy.title"], "Anna"]);
    for (const line of [
      it_["rights.copy.scope"],
      it_["rights.copy.review"],
      "  1. Giorno: 2 dicembre 2026",
      "     Stanza: Ingresso",
      "     Larghezza: 160,5 cm",
      "     Comprato: No",
      // The second line of a value cannot look like another value.
      "     Nota: Soft",
      "        Width: 9 cm",
      "  2. Secondi: 12",
      "  3. Secondi: 9",
      `  ${it_["rights.copy.empty"]}`,
      "  Non incluso: Punteggio. Ordina i tappeti.",
      `  ${it_["rights.copy.technical"]}`,
      `  ${it_["rights.copy.staff"]}`,
      `  ${it_["rights.copy.others"]}`,
      "  Resta anche dopo la revoca del consenso: La garanzia.",
      "Record di tipo rugs.note del plugin com.example.rugs",
    ])
      expect(text.split("\n"), line).toContain(line);
    // An hour says of which zone it is.
    expect(text).toMatch(/Ora: 2 dicembre 2026.*\d\d:\d\d \S+/);
    expect(text).toContain("Da verificare: Prova del tappeto.");
    expect(text).toContain("Da verificare: Record di tipo rugs.note del plugin com.example.rugs.");
    // A value that is not in these records is not named.
    expect(text).not.toContain("Margine");
    expect(await (await get("en", "&format=txt")).text()).toContain("  1. Day: December 2, 2026");
  });

  it("puts the same words in the JSON file, without the paths of the card", async () => {
    const body = await (await get("en")).json();
    expect(body.review).toBe(true);
    expect(body.data.plugins[0]).toMatchObject({
      title: "Rug fitting",
      records: [[[{ name: "Day", value: "December 2, 2026" }, {}, {}, {}, {}, {}], [{}], [{}]], []],
    });
    expect(body.data.plugins[1]).toMatchObject({ records: [], notes: [expect.any(String)] });
    expect(JSON.stringify(body)).not.toMatch(/trials|operator|"client"|"score"/);
  });

  it("names the included regime on quotes and orders only when frozen there", async () => {
    const quote = { mode: "included_only", lines: [{ gross_minor: "1024" }] };
    const order = { document: { tax: { mode: "included_only" } } };
    const split = { number: "1" };
    answer([], false, { quotes: [quote, split], orders: [order, split] });
    for (const [locale, taxes] of [
      ["it", "Imposte incluse"],
      ["en", "Taxes included"],
    ] as const) {
      const { data } = await (await get(locale)).json();
      expect(data.quotes).toEqual([{ ...quote, taxes }, split]);
      expect(data.orders).toEqual([{ ...order, taxes }, split]);
    }
  });

  it("says in words what an imported document leaves open", async () => {
    const complete = {
      kind: "order",
      number: "ORD-1",
      revision: 1,
      document: { number: "ORD-1", money: { payableMinor: "1102", vatMinor: "101" } },
    };
    // A database without 0175 also gives what an older version ignored.
    const { document } = complete;
    const ignored = {
      ...complete,
      document: {
        ...document,
        label: "Ignored",
        money: { ...document.money, taxesNotRecorded: true },
      },
    };
    const open = {
      kind: "order",
      number: null,
      revision: 1,
      authorNotRecorded: true,
      document: {
        label: "Archive 12",
        money: { currency: "EUR", payableMinor: "150000", taxesNotRecorded: true },
      },
    };
    answer([], false, { holders: [], salesRevisions: [complete, ignored, open] });
    for (const [language, words, name] of [
      ["en", en, "Archive 12 (label given at import)"],
      ["it", it_, "Archive 12 (etichetta data all'importazione)"],
    ] as const)
      expect((await (await get(language)).json()).data.salesRevisions, language).toEqual([
        complete,
        complete,
        {
          ...open,
          name,
          author: words["record.author.notRecorded"],
          taxes: words["record.taxes.notRecorded"],
        },
      ]);
    const known = { kind: "receipt", amount: "100", date: "2024-02-29" };
    const unknown = { ...known, date: null, dateNotRecorded: true, authorNotRecorded: true };
    const word = { kind: "confirmation", amount: "0", paid: "0", date: null, means: null };
    const paid = { ...known, means: "cash" };
    const how = [known, { ...known, kind: "reversal" }].map((row) => ({ ...row, means: null }));
    answer([], false, { holders: [], payments: [known, unknown, word, paid, ...how] });
    expect((await (await get("it")).json()).data.payments).toEqual([
      known,
      { ...unknown, day: "data non nota", author: "Autore non registrato" },
      { ...word, balance: "Saldo confermato: pagato in tutto" },
      paid,
      ...how.map((row) => ({ ...row, how: "mezzo non registrato" })),
    ]);
    const signed = { name: "signed.pdf", mediaType: "application/pdf" };
    const file = { ...signed, name: "scan.pdf", authorNotRecorded: true };
    answer([], false, { holders: [], originals: [signed, file] });
    expect((await (await get("it")).json()).data.originals).toEqual([
      signed,
      { ...file, author: "Autore non registrato" },
    ]);
    answer([], false, { holders: [], salesRevisions: null });
    expect((await (await get("en")).json()).data.salesRevisions).toBeNull();
  });

  it("says when nothing is held, and when the database is too old to tell", async () => {
    answer([], false, { holders: [] });
    const none = await (await get("en", "&format=txt")).text();
    expect(none).toContain(en["rights.copy.none"]);
    expect(none).toContain(en["rights.copy.holdersNone"]);
    expect(none).not.toContain(en["rights.copy.review"]);
    answer(null, true, { holders: null });
    const old = await (await get("en", "&format=txt")).text();
    expect(old).toContain(en["rights.copy.older"]);
    for (const claim of [
      "rights.copy.none",
      "rights.copy.holders",
      "rights.copy.holdersNone",
    ] as const)
      expect(old).not.toContain(en[claim]);
    expect(await (await get("en")).json()).toMatchObject({
      notice: en["rights.copy.older"],
      data: { plugins: null },
    });
  });

  it("says what happened to the links of the documents, and who had the contact", async () => {
    const italian = await (await get("it", "&format=txt")).text();
    for (const line of [
      /^Documenti personali$/m,
      /^ {2}Rug plan$/m,
      /^ {4}Creato: 1 novembre 2026/m,
      /^ {4}Stampa richiesta: 2 novembre 2026/m,
      /^ {4}Link creato: 3 novembre 2026/m,
      /^ {4}Link chiuso a mano: 4 novembre 2026/m,
      /^ {4}Link rinnovato: 1 dicembre 2026/m,
      /^ {4}Il link apre il documento fino a: 31 dicembre 2026/m,
      /^ {2}Un documento è in verifica\./m,
      /^Chi ha avuto in carico il contatto$/m,
      /^ {2}1 ottobre 2026.*: da Giulia a Marco$/m,
      /^ {2}5 ottobre 2026.*: Paola ha preso in carico il contatto da una persona del personale$/m,
    ])
      expect(italian).toMatch(line);
    // The content is in the other file, and an event without words is not invented.
    expect(italian).not.toMatch(/Qk9EWQ|a_later_event/);
    const english = await (await get("en", "&format=txt")).text();
    expect(english).toMatch(/^ {2}October 1, 2026.*: from Giulia to Marco$/m);
  });

  /** One moment in a record, in a document with its link, and in a hand-over. */
  const moment = (at: string) => {
    const seen = { ...fitting, records: [{ company: [], groups: [[{ f: 1, v: at }]] }] };
    const history = [
      { event: "created", at },
      { event: "link_made", at },
    ];
    return {
      review: false,
      data: {
        contact: { name: "Anna" },
        plugins: [seen],
        personalDocuments: [{ title: "Plan", history, linkExpires: at }],
        holders: [{ at, taken: false, from: "Giulia", to: "Marco" }],
      },
    };
  };
  it.each(["America/Los_Angeles", "Pacific/Auckland", "UTC"])(
    "writes every time in the zone of the company when the server is in %s",
    async (zone) => {
      vi.stubEnv("TZ", zone);
      expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
      for (const [at, day] of [
        ["2026-12-02T22:59:00Z", "2 dicembre 2026 alle ore 23:59 CET"],
        ["2026-12-02T23:01:00Z", "3 dicembre 2026 alle ore 00:01 CET"],
        ["2026-07-01T21:59:00Z", "1 luglio 2026 alle ore 23:59 CEST"],
        ["2026-07-01T18:01:00-04:00", "2 luglio 2026 alle ore 00:01 CEST"],
      ] as const) {
        rights.mockResolvedValue({ ...moment(at), timeZone: "Europe/Rome" });
        const text = await (await get("it", "&format=txt")).text();
        expect(text.match(/\d+ \p{L}+ 2026.*?\d\d:\d\d \S+?(?=:|$)/gmu)).toEqual(
          Array(5).fill(day),
        );
        const json = await (await get("it")).json();
        expect(json.data.plugins[0].records[0][0][0].value).toBe(day);
      }
      // A database one version older does not know the zone.
      rights.mockResolvedValue(moment("2026-12-02T23:01:00Z"));
      expect(await (await get("it", "&format=txt")).text()).toContain("alle ore 23:01 UTC");
    },
  );
  afterEach(() => vi.unstubAllEnvs());

  it("lets no value, name or title change how the text file reads", async () => {
    const turned = [0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e]
      .concat([0x2066, 0x2067, 0x2068, 0x2069, 0x206a, 0x206f])
      .concat([0, 7, 8, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x80, 0x9b, 0x9f]);
    const bad = `a${String.fromCodePoint(...turned)}b`;
    const good = "Perché è così 👩‍👩‍👧 🏳️‍🌈 مرحبا שלום می‌خواهم";
    const held = (name: string, note: string) => ({
      review: false,
      timeZone: "Europe/Rome",
      data: {
        contact: { name },
        plugins: [{ ...fitting, records: [{ company: [], groups: [[{ f: 5, v: note }]] }] }],
        personalDocuments: [{ title: name, history: [] }],
        holders: [{ at: "2026-10-01T09:00:00Z", taken: false, from: name, to: name }],
      },
    });
    rights.mockImplementation(async () => held(`${bad}\nX: y`, `${bad}\r\n${good}\tend`));
    const text = await (await get("en", "&format=txt")).text();
    expect(text).not.toMatch(/(?!\n)[\p{Cc}\p{Bidi_Control}\u206a-\u206f]/u);
    const lines = text.split("\n");
    expect(lines[1]).toBe("ab X: y");
    expect(lines).toContain("  ab X: y");
    expect(lines).toContain("  Note: ab");
    expect(lines).toContain(`        ${good} end`);
    expect(text).toMatch(/: from ab X: y to ab X: y$/m);
    expect(text.split(en["rights.copy.cleaned"])).toHaveLength(2);
    const { data } = await (await get("en")).json();
    expect(data.plugins[0].records[0][0][0].value).toBe(`${bad}\r\n${good}\tend`);
    expect([data.contact.name, data.holders[0].from]).toEqual(Array(2).fill(`${bad}\nX: y`));
    // One of them alone is enough for the sentence, wherever it is, and nothing else is.
    for (const [name, note] of [
      ["Anna", bad],
      [bad, "x"],
    ] as const) {
      rights.mockResolvedValue(held(name, note));
      expect(await (await get("it", "&format=txt")).text()).toContain(it_["rights.copy.cleaned"]);
    }
    rights.mockResolvedValue(held(good, `${good}\n\tx`));
    const clean = await (await get("en", "&format=txt")).text();
    expect(clean).toContain(`Note: ${good}\n         x`);
    expect(clean).not.toContain(en["rights.copy.cleaned"]);
  });

  it("answers nothing to whoever may not export the person", async () => {
    rights.mockResolvedValue(null);
    for (const format of ["", "&format=txt"]) {
      const response = await get("en", format);
      expect([response.status, await response.text()]).toEqual([404, ""]);
    }
  });
});
