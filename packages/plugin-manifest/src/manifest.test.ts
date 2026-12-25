// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkManifestJson, MAX_ACTION_VERSION, parseActionRef, summarize } from "./index.ts";
import {
  checkManifest,
  checkStoredManifest,
  type PluginManifest,
  purposeErasureComplete,
} from "./validate.ts";

it("requires a review rule on every printable text and note", () => {
  const title = { en: "Sample", it: "Esempio" };
  const resource = "sample.sheet";
  const label = "sample";
  for (const component of ["text", "note"]) {
    const field = {
      component,
      label,
      name: "memo",
      maxLength: 90,
      review: "optional" as string | undefined,
    };
    const manifest = card({
      data: {
        adds: { recordTypes: [resource], numberSeries: ["sample"] },
        export: false,
        search: [],
        grants: [
          { resource, op: "read", fields: ["value", "version"] },
          { resource, op: "create", fields: ["record_key", "label", "value"] },
        ],
      },
      actions: [
        { id: "sample.measure", version: 1, risk: "read", effects: [] },
        { id: "sample.save", version: 1, risk: "internal_write", effects: ["records.write"] },
      ],
      ui: [
        {
          slot: "contact.detail.tab",
          kind: "declarative",
          view: "./ui/sheet.json",
          content: {
            title,
            messages: { en: { sample: title.en }, it: { sample: title.it } },
            blocks: [{ component: "button", label }],
            flow: {
              resource,
              series: "sample",
              calculate: "sample.measure@1",
              confirm: "sample.save@1",
              blocks: [
                { component: "step", label },
                field,
                { component: "summary", label },
                { component: "preview", label },
              ],
            },
          },
        },
      ],
    });
    expect(checkManifestJson(JSON.stringify(manifest))).toMatchObject({ ok: true });
    field.review = undefined;
    expect(checkManifestJson(JSON.stringify(manifest)).ok).toBe(false);
  }
});

const VENDITE_IT = [
  'Il plugin "com.weft.vendite" ("0.1.0") dichiara come editore "weft". Il manifesto dichiara quanto segue.',
  "Aggiunge preventivi e ordini. Legge nome e telefono dei contatti.",
  "Crea preventivi con il riferimento al contatto e le righe.",
  'Quando emette l\'evento di bozza del preventivo ("sales.quote.drafted@1") invia il riferimento al preventivo.',
  'Azione "sales.quote.draft@1". Rischio dichiarato: modifica dei dati interni.',
  'Dichiara azioni che scrivono record. Chiama le azioni del core "core.contact.read@1".',
  'Offre le funzionalità preventivi ("sales.quotes", "1") e ordini ("sales.orders", "1").',
].join(" ");
const VENDITE_EN = [
  'Plugin "com.weft.vendite" ("0.1.0") lists "weft" as its publisher. The manifest declares the following.',
  "Adds quotes and orders. Reads the name and phone of contacts.",
  "Creates quotes with access to contact reference and line items.",
  'When it emits the quote drafted event ("sales.quote.drafted@1"), sends quote reference.',
  'Action "sales.quote.draft@1". Declared risk: changing internal data.',
  'Declares actions that write records. Calls core actions "core.contact.read@1".',
  'Provides the capabilities quotes ("sales.quotes", "1") and orders ("sales.orders", "1").',
].join(" ");

function card(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: 2,
    id: "com.weft.vendite",
    version: "0.1.0",
    publisher: "weft",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: { "sales.quotes": "1", "sales.orders": "1" },
    data: {
      adds: { recordTypes: ["sales.quote", "sales.order"] },
      grants: [{ resource: "core.contact", op: "read", fields: ["name", "phone"] }],
      export: false,
      search: [],
    },
    actions: [],
    ...patch,
  };
}

it("takes a name and a sentence of the author in both languages, and quotes them", () => {
  const about = {
    name: { en: "Workshop board", it: "Lavagna" },
    description: { en: "Shows the bench.", it: "Mostra il banco" },
  };
  const good = checkManifest(card({ about }));
  if (!good.ok) throw new Error("Expected a valid card");
  expect(good.summary.en).toContain(
    'Its author calls it "Workshop board" and describes it so: "Shows the bench".',
  );
  expect(good.summary.it).toContain(
    `L'autore lo chiama "Lavagna" e lo descrive così: "Mostra il banco".`,
  );
  expect(checkManifest(card({ about: { ...about, work: "after_sales" } })).ok).toBe(true);
  for (const wrong of [
    { name: about.name },
    { description: about.description },
    { ...about, name: { en: "Board" } },
    { ...about, work: "kitchen" },
    { ...about, official: true },
    { ...about, name: { ...about.name, en: "" } },
    { ...about, name: { ...about.name, en: "x".repeat(61) } },
    ...[
      "\u0000",
      "\u0007",
      "\u200e",
      "\u200f",
      "\u202a",
      "\u202e",
      "\u2066",
      "\u2069",
      "\u061c",
    ].flatMap((hidden) => [
      { ...about, name: { ...about.name, en: `abc${hidden}def` } },
      { ...about, description: { ...about.description, it: `abc${hidden}def` } },
    ]),
    { ...about, name: { ...about.name, en: "two\nlines" } },
    { ...about, description: { ...about.description, it: "x".repeat(201) } },
  ])
    expect(checkManifest(card({ about: wrong })).ok, JSON.stringify(wrong)).toBe(false);
});

it("applies the same closed format-2 contract to JSON admission and stored cards", () => {
  const action = { id: "sample.preview", version: 1, risk: "read", effects: [] };
  const view = { kind: "declarative", view: "./ui/preview.json" };
  const manifest = card({
    engines: { weft: ">=1.0.0 <2.0.0" },
    requiresCapabilities: { "tax.regime": "^1", "conversations.channel": "^1" },
    actions: [
      { ...action, calls: ["core.contact.read@1"] },
      { ...action, version: MAX_ACTION_VERSION },
    ],
    ui: [
      { ...view, slot: "contact.detail.tab" },
      { ...view, slot: "app.menu" },
    ],
  });
  const admitted = checkManifestJson(JSON.stringify(manifest));
  if (!admitted.ok) throw new Error("Expected a valid format-2 fixture");
  expect(checkStoredManifest(JSON.parse(JSON.stringify(admitted.manifest)))).toEqual({
    ok: true,
    manifest: admitted.manifest,
  });

  for (const [patch, code] of [
    [{ format: 3 }, "value"],
    [{ engines: { weft: ">1.0.0 <1.0.1" } }, "version_range"],
    [{ requiresCapabilities: { "sample.unknown": "^1" } }, "capability"],
    [{ providesCapabilities: { "sample.unknown": "1" } }, "capability"],
    [{ actions: [action, { ...action }] }, "duplicate"],
    [{ actions: [{ ...action, extra: true }] }, "unknown_property"],
    [{ ui: [{ ...view, slot: "app.unknown" }] }, "unknown_slot"],
    [{ unexpected: true }, "unknown_property"],
  ] as const) {
    const input = { ...manifest, ...patch };
    const reloaded = checkStoredManifest(input);
    expect(reloaded).toMatchObject({ ok: false, issue: { code } });
    expect(checkManifestJson(JSON.stringify(input))).toMatchObject({
      ok: false,
      issues: [reloaded.ok ? null : reloaded.issue],
    });
  }
});

describe("checkManifest", () => {
  it("explains the Vendite manifest in Italian", () => {
    const raw = JSON.parse(readFileSync("fixtures/vendite.manifest.json", "utf8")) as unknown;
    const result = checkManifest(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.summary.it).toBe(VENDITE_IT);
    expect(result.summary.en).toBe(VENDITE_EN);
    expect(summarize(result.manifest, "it")).toBe(VENDITE_IT);
    expect(() => summarize(raw as typeof result.manifest, "it")).toThrow(TypeError);
    expect(result.manifest.actions[0]?.calls).toEqual(["core.contact.read@1"]);
  });

  it("rejects a wildcard field", () => {
    const data = {
      grants: [{ resource: "core.contact", op: "read", fields: ["*"] }],
      export: false,
      search: [],
    };
    const result = checkManifest(card({ data }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toEqual([{ code: "pattern", path: "manifest.data.grants[0].fields[0]" }]);

    const nested = checkManifest(
      card({
        data: {
          grants: [{ resource: "core.contact", op: "read", fields: ["address.*"] }],
          export: false,
          search: [],
        },
      }),
    );
    expect(nested.ok).toBe(false);
    if (nested.ok) return;
    expect(nested.issues).toEqual(result.issues);
  });

  it("keeps consent revocable even when the proof is immutable", () => {
    const proof = "shared.proof",
      state = "shared.state";
    const check = (immutable: boolean, ai?: object) =>
      checkManifest(
        card({
          data: {
            adds: { companyRecordTypes: [proof, state] },
            search: [],
            export: false,
            grants: [],
            companySchemas: {
              [proof]: { immutable: true },
              [state]: {
                immutable,
                publicFields: { use: "text", ref: "text", withdrawn: "boolean" },
              },
            },
            consentEvidence: {
              proof,
              state,
              purposes: ["archive", "medical", "sharing"],
              ...(ai ? { ai } : {}),
              fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn" },
            },
          },
        }),
      );
    const describe = (fields: object[]) => ({ describe: { instruction: "Describe.", fields } });
    const field = { name: "side", values: ["left", "right"] };
    const ai = { health: "medical", providers: { surplus: "sharing" }, actions: describe([field]) };
    expect(check(false, ai).ok).toBe(true);
    for (const [unit, min, max, decimals] of [
      ["cm", 0, 300, 1],
      ["mm", 0, 3000, 1],
      ["kg", 0, 700, 1],
      ["%", 0, 100, 1],
      ["deg", -180, 180, 1],
      ["mmHg", 0, 300, 1],
      ["kPa", 0, 100, 2],
      ["punti", 0, 100, 1],
    ] as const) {
      const valid = (data: object) =>
        check(false, { ...ai, actions: describe([{ name: "length", unit, ...data }]) }).ok;
      expect(valid({ min, max, decimals })).toBe(true);
      expect(valid({ min: 1, max: 10, decimals: 0 })).toBe(true);
      for (const data of [
        {},
        { min, max },
        { min, decimals },
        { max, decimals },
        { min: min - 1, max, decimals },
        { min, max: max + 1, decimals },
        { min, max, decimals: decimals + 1 },
        { min: max, max: min, decimals },
        { min: 1.2, max, decimals: 0 },
        { min, max, decimals, unit: "unknown" },
        { min, max, decimals, values: ["left"] },
        { min, max, decimals, name: "phone" },
      ])
        expect(valid(data)).toBe(false);
    }
    for (const providers of [
      {},
      { surplus: "medical" },
      { surplus: "unknown" },
      { surplus: "sharing", orbio: "sharing" },
    ])
      expect(check(false, { ...ai, providers }).ok).toBe(false);
    for (const fields of [
      [],
      [field, field],
      [{ name: "text" }],
      [{ name: "phone", unit: "cm" }],
      [{ ...field, unit: "cm" }],
      [{ ...field, values: [] }],
      [{ ...field, values: ["free text"] }],
    ])
      expect(check(false, { ...ai, actions: describe(fields) }).ok).toBe(false);
    expect(check(false).ok).toBe(true);
    expect(check(true)).toMatchObject({
      ok: false,
      issues: [{ code: "reference", path: "manifest.data.consentEvidence" }],
    });
  });

  it("accepts erase promises only when purpose erasure is declared", () => {
    const proof = "shared.proof",
      state = "shared.state";
    const copy = {
      version: "1",
      self: {
        question: "May we keep this record?",
        explanation: "We keep the record for this purpose.",
        decline: "You can still use the service.",
        detail: "You can change this later.",
        yes: "Saved.",
        no: "We'll delete them",
      },
      parent: {
        question: "May we keep this record?",
        explanation: "We keep the record for this purpose.",
        decline: "You can still use the service.",
        detail: "You can change this later.",
        yes: "Saved.",
        no: "We'll delete them",
      },
      guardian: {
        question: "May we keep this record?",
        explanation: "We keep the record for this purpose.",
        decline: "You can still use the service.",
        detail: "You can change this later.",
        yes: "Saved.",
        no: "We'll delete them",
      },
      soleParent: {
        question: "May we keep this record?",
        explanation: "We keep the record for this purpose.",
        decline: "You can still use the service.",
        detail: "You can change this later.",
        yes: "Saved.",
        no: "We'll delete them",
      },
      renew: {
        question: "May we keep this record?",
        explanation: "We keep the record for this purpose.",
        decline: "You can still use the service.",
        detail: "You can change this later.",
        yes: "Saved.",
        no: "We'll delete them",
      },
      declared: {
        question: "May we keep this record?",
        explanation: "We keep the record for this purpose.",
        decline: "You can still use the service.",
        detail: "You can change this later.",
        yes: "Saved.",
        no: "We'll delete them",
      },
    };
    const data = {
      adds: { companyRecordTypes: [proof, state] },
      search: [],
      export: false,
      grants: [],
      companySchemas: {
        [proof]: { immutable: true },
        [state]: {
          publicFields: { use: "text", ref: "text", withdrawn: "boolean" },
        },
      },
      consentEvidence: {
        proof,
        state,
        purposes: ["archive"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn" },
      },
      consentRequests: { archive: copy },
    };
    expect(checkManifest(card({ data })).ok).toBe(false);
    expect(
      checkManifest(
        card({
          data: {
            ...data,
            purposeErasure: {
              version: 1,
              records: [
                { resource: proof, purpose: "archive", erase: "record" },
                { resource: state, purpose: "archive", erase: "record" },
              ],
            },
          },
        }),
      ).ok,
    ).toBe(true);
    // A type left out, or the proof declared as not belonging, keeps the promise closed.
    for (const records of [
      [{ resource: proof, purpose: "archive", erase: "record" }],
      [
        { resource: proof, purpose: "archive", erase: "none" },
        { resource: state, purpose: "archive", erase: "record" },
      ],
    ])
      expect(
        checkManifest(card({ data: { ...data, purposeErasure: { version: 1, records } } })).ok,
      ).toBe(false);
  });

  it("says what the export of a person shows, and refuses a card that contradicts itself", () => {
    const type = "bottega.fitting";
    const said = (en: string, it: string) => ({ en, it });
    const name = said("Name", "Nome");
    const check = (record: object, erase: object = { erase: "record", owner: "client" }) =>
      checkManifestJson(
        JSON.stringify(
          card({
            data: {
              adds: { recordTypes: [type] },
              search: [],
              export: false,
              grants: [],
              purposeErasure: {
                version: 1,
                records: [{ resource: type, purpose: "care", ...erase }],
              },
              personExport: {
                version: 1,
                records: [
                  { resource: type, title: said("Fitting", "Prova"), owner: "client", ...record },
                ],
              },
            },
          }),
        ),
      );
    const width = { path: "width", name: said("Width", "Larghezza"), unit: "cm" };
    const score = {
      path: "score",
      as: "company",
      name: said("Score", "Punteggio"),
      why: said("It sorts the rugs.", "Ordina i tappeti."),
    };
    const good = check({ fields: [width], withheld: [{ path: "client", as: "technical" }, score] });
    if (!good.ok) throw Error(JSON.stringify(good));
    expect(good.summary.en).toContain('"Fitting" shows "Width".');
    expect(good.summary.en).toContain('it leaves out "Score", and why.');
    expect(good.summary.it).toContain("codici tecnici, dati del personale o di altre persone");
    expect(good.summary.it).toContain('"client"');
    // Shown after a withdrawal only with the reason, when no purpose erases it for the same owner.
    const kept = said("The law asks for it.", "Lo chiede la legge.");
    for (const erase of [
      { erase: "none" },
      { erase: "record", owner: "partner" },
      { erase: "parts", parts: [{ path: "widthInner", owner: "client" }] },
    ]) {
      expect(check({ fields: [width] }, erase)).toMatchObject({
        ok: false,
        issues: [{ code: "required" }],
      });
      expect(check({ fields: [width], kept }, erase).ok).toBe(true);
    }
    // The words for a code are the deepest part of a card that an owner installs as text.
    const room = { path: "room", name, values: { living: said("Living room", "Salotto") } };
    expect(check({ fields: [room] }).ok).toBe(true);
    const deeper = { ...room, values: { living: { en: { x: 1 } } } };
    expect(check({ fields: [deeper] })).toMatchObject({ issues: [{ code: "depth" }] });
    const inner = { path: "size.width", name };
    expect(
      check({ fields: [inner] }, { erase: "parts", parts: [{ path: "size", owner: "client" }] }).ok,
    ).toBe(true);
    for (const bad of [
      { resource: "bottega.other", fields: [width] },
      { fields: [width, width] },
      { fields: [inner], withheld: [{ path: "size", as: "staff" }] },
      { fields: [{ ...width, kind: "date", values: { a: name } }] },
      { fields: [width], withheld: [{ path: "score", as: "company" }] },
      { fields: [width], withheld: [{ ...score, as: "technical" }] },
      { fields: [width], withheld: [{ path: "x", as: "secret" }] },
      { fields: [{ ...width, name: said("Name\nForged", "Nome") }] },
    ])
      expect(check(bad).ok, JSON.stringify(bad)).toBe(false);
  });

  it("names the person of each part, nested lists included, and stays complete", () => {
    const visits = "clinic.visits",
      notes = "clinic.notes";
    const flow = {
      id: "visit",
      slot: "contact.tab",
      title: "Visit",
      content: {
        flow: {
          resource: visits,
          purpose: "care",
          blocks: [
            { name: "patient", component: "person", label: "Patient" },
            { name: "weight", component: "number", label: "Weight", protected: true },
          ],
        },
      },
    };
    const declare = (records: unknown[], ui: unknown[] = []) =>
      checkManifest(
        card({
          ui,
          data: {
            adds: { recordTypes: [visits, notes] },
            search: [],
            export: false,
            grants: [],
            purposeErasure: { version: 1, records },
          },
        }),
      );
    const valid = [
      {
        resource: visits,
        purpose: "care",
        erase: "parts",
        parts: [
          { path: "readings[].value", owner: "readings[].person" },
          { path: "scan", file: true },
        ],
      },
      { resource: notes, purpose: "care", erase: "none" },
    ];
    const plain = declare(valid);
    expect(plain.ok).toBe(true);
    if (plain.ok) {
      expect(purposeErasureComplete(plain.manifest, "care")).toBe(true);
      expect(purposeErasureComplete(plain.manifest, "other")).toBe(false);
    }
    for (const records of [
      // duplicate entry, unknown type, parts without "parts", owner and person together
      [...valid, valid[1]],
      [{ resource: "clinic.unknown", purpose: "care", erase: "record" }],
      [{ resource: visits, purpose: "care", erase: "record", parts: [{ path: "x" }] }],
      [{ resource: visits, purpose: "care", erase: "record", owner: "a", person: "b" }],
      [{ resource: notes, purpose: "care", erase: "none", owner: "who" }],
      // a person that is not a person block of a flow writing the type
      [{ resource: visits, purpose: "care", erase: "record", person: "patient" }],
      // a path with a wrong shape
      [{ resource: visits, purpose: "care", erase: "parts", parts: [{ path: "a..b" }] }],
      [
        {
          resource: visits,
          purpose: "care",
          erase: "parts",
          parts: [{ path: "weight" }, { path: "weight" }],
        },
      ],
    ])
      expect(declare(records).ok).toBe(false);
    // Until a flow declares person blocks, a part cannot name one (see the flow contract).
    expect(
      declare([
        { resource: visits, purpose: "care", erase: "parts", parts: [{ path: "w", person: "p" }] },
      ]).ok,
    ).toBe(false);
    // A protected block of the purpose's flow left out keeps the declaration incomplete.
    const stored = (parts: unknown[]) =>
      ({
        ui: [flow],
        data: {
          adds: { recordTypes: [visits, notes] },
          purposeErasure: {
            version: 1,
            records: [
              { resource: visits, purpose: "care", erase: "parts", parts },
              { resource: notes, purpose: "care", erase: "none" },
            ],
          },
        },
      }) as unknown as PluginManifest;
    expect(purposeErasureComplete(stored([{ path: "weight", person: "patient" }]), "care")).toBe(
      true,
    );
    expect(purposeErasureComplete(stored([{ path: "scan", file: true }]), "care")).toBe(false);
  });

  it("keeps company scope separate from subject fields and visibility", () => {
    const resource = "prices.list";
    const check = (extra: object = {}, op = "read", fields = ["label"]) =>
      checkManifest(
        card({
          data: {
            adds: { companyRecordTypes: [resource] },
            companySchemas: { [resource]: { scope: "company", ...extra } },
            grants: [{ resource, op, fields }],
            export: false,
            search: [],
          },
        }),
      ).ok;
    expect(check()).toBe(true);
    expect(check({ access: "owner" })).toBe(true);
    expect(check({ access: "owner", scope: undefined })).toBe(false);
    expect(check({ access: "plugin.reserved" })).toBe(true);
    expect(check({ access: "plugin.reserved", scope: undefined })).toBe(false);
    for (const access of [
      null,
      true,
      "all",
      "admin",
      "",
      "contact.name",
      "plugin.read",
      "lab.recipe",
      "plugin.",
      ".reserved",
      "Plugin.reserved",
      "plugin.reserved.more",
      "plugin.reserved\n",
      "owner\n",
    ])
      expect(check({ access }), JSON.stringify(access)).toBe(false);
    for (const visibility of ["any", "all"]) expect(check({ visibility })).toBe(false);
    expect(check({ publicFields: { contactId: "text" } })).toBe(false);
    expect(check({}, "link", ["subject"])).toBe(false);
    expect(check({}, "read", ["contact_id"])).toBe(false);
  });
  it("refuses a reserved type named anywhere but in its declaration", () => {
    const resource = "prices.list";
    const check = (access: string, extra: object = {}, data: object = {}) =>
      checkManifest(
        card({
          data: {
            adds: { companyRecordTypes: [resource] },
            companySchemas: { [resource]: { scope: "company", access } },
            grants: [{ resource, op: "read", fields: ["value"] }],
            export: false,
            search: [],
            ...data,
          },
          ...extra,
        }),
      ).ok;
    const emits = { events: { emits: [{ id: resource, version: 1, fields: ["value"] }] } };
    const labels = { fiscalIdentifiers: [resource] };
    for (const extra of [emits, labels]) {
      expect(check("owner", extra)).toBe(true);
      expect(check("plugin.reserved", extra)).toBe(false);
    }
    const erasure = {
      purposeErasure: { version: 1, records: [{ resource, purpose: "care", erase: "none" }] },
    };
    expect(check("plugin.reserved", {}, erasure)).toBe(check("owner", {}, erasure));
  });
  it("says who reads a record type with a permission, and nothing new without one", () => {
    const summary = (access?: "owner" | "plugin.reserved") => {
      const result = checkManifest(
        card({
          data: {
            adds: { companyRecordTypes: ["prices.list"] },
            companySchemas: { "prices.list": { scope: "company", ...(access ? { access } : {}) } },
            grants: [{ resource: "prices.list", op: "read", fields: ["label"] }],
            export: false,
            search: [],
          },
        }),
      );
      if (!result.ok) throw Error("invalid card");
      return result.summary;
    };
    expect(summary("plugin.reserved").en).toContain(
      'Only the owner and people with the permission "plugin.reserved" read "prices.list".',
    );
    expect(summary("plugin.reserved").it).toContain(
      'Solo il titolare e chi ha il permesso "plugin.reserved" leggono "prices.list".',
    );
    expect(summary("owner")).toEqual(summary());
  });
  it("restricts link grants to the subject of a company record", () => {
    const check = (resource: string, fields: string[], immutable: unknown = true) =>
      checkManifest(
        card({
          data: {
            adds: { companyRecordTypes: ["shared.proof"] },
            companySchemas: { "shared.proof": { immutable } },
            grants: [{ resource, op: "link", fields }],
            export: false,
            search: [],
          },
        }),
      );
    expect(check("shared.proof", ["subject"]).ok).toBe(true);
    expect(check("shared.proof", ["subject"], "true").ok).toBe(false);
    expect(check("shared.proof", ["value"]).ok).toBe(false);
    expect(check("core.contact", ["subject"]).ok).toBe(false);
  });

  it("keeps one grant per operation", () => {
    const twice = checkManifest(
      card({
        data: {
          grants: [
            { resource: "core.contact", op: "read", fields: ["name"] },
            { resource: "core.contact", op: "read", fields: ["phone"] },
          ],
          export: false,
          search: [],
        },
      }),
    );
    expect(twice.ok).toBe(false);
    if (twice.ok) return;
    expect(twice.issues).toEqual([{ code: "duplicate_grant", path: "manifest.data.grants[1]" }]);

    const split = checkManifest(
      card({
        data: {
          grants: [
            { resource: "core.contact", op: "read", fields: ["name", "phone"] },
            { resource: "core.contact", op: "update", fields: ["name"] },
            { resource: "core.file", op: "read", scope: "own_plugin" },
            { resource: "core.file", op: "create", scope: "own_plugin" },
          ],
          export: false,
          search: [],
        },
      }),
    );
    expect(split.ok).toBe(true);
    if (!split.ok) return;
    const update = split.manifest.data.grants[1];
    expect(update).toEqual({ resource: "core.contact", op: "update", fields: ["name"] });
  });

  it("keeps a write field and its child as two exact paths", () => {
    const result = checkManifest(
      card({
        data: {
          adds: { lineKinds: [{ key: "bottega.shelf", schema: "./line.json" }] },
          grants: [
            {
              resource: "sales.quote",
              op: "update",
              fields: ["lines", "lines[kind=bottega.shelf].ext"],
            },
          ],
          export: false,
          search: [],
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.data.grants[0]).toEqual({
      resource: "sales.quote",
      op: "update",
      fields: ["lines", "lines[kind=bottega.shelf].ext"],
    });
  });

  it("rejects a plugin id used as a capability", () => {
    const byPlugin = checkManifest(card({ requiresCapabilities: { "com.weft.vendite": "^1" } }));
    expect(byPlugin.ok).toBe(false);
    if (byPlugin.ok) return;
    expect(byPlugin.issues).toEqual([
      { code: "capability", path: 'manifest.requiresCapabilities["com.weft.vendite"]' },
    ]);

    const byName = checkManifest(
      card({ requiresCapabilities: { "sales.quotes": "^1", "sales.orders": "^1" } }),
    );
    expect(byName.ok).toBe(true);
  });

  it("accepts a core action reference in id@version form and rejects a bare id", () => {
    expect(MAX_ACTION_VERSION).toBe(2_147_483_647);
    expect(parseActionRef("core.system.installed@1")).toEqual({
      id: "core.system.installed",
      version: 1,
    });
    expect(parseActionRef("test.site.added@2147483647")).toEqual({
      id: "test.site.added",
      version: 2_147_483_647,
    });
    expect(parseActionRef("core.contact.read")).toBeUndefined();
    expect(parseActionRef("core.contact.read@0")).toBeUndefined();
    expect(parseActionRef("core.contact.read@2147483648")).toBeUndefined();
    expect(parseActionRef("*@1")).toBeUndefined();

    const accepted = checkManifest(
      card({
        actions: [
          {
            id: "sales.quote.draft",
            version: 1,
            risk: "read",
            effects: [],
            calls: ["core.contact.read@1"],
          },
        ],
      }),
    );
    expect(accepted.ok).toBe(true);

    const rejected = checkManifest(
      card({
        actions: [
          {
            id: "sales.quote.draft",
            version: 1,
            risk: "read",
            effects: [],
            calls: ["core.contact.read"],
          },
        ],
      }),
    );
    expect(rejected.ok).toBe(false);
    if (rejected.ok) return;
    expect(rejected.issues).toEqual([{ code: "pattern", path: "manifest.actions[0].calls[0]" }]);
  });

  it("accepts the fictional Bottega card when the view is declarative", () => {
    const raw = JSON.parse(readFileSync("fixtures/bottega.manifest.json", "utf8")) as unknown;
    const result = checkManifest(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const italian = [
      'Il plugin "com.example.bottega" ("1.0.0") dichiara come editore "example". Il manifesto dichiara quanto segue.',
      'Aggiunge "bottega.item", "bottega.visit" e "bottega.home_visit".',
      'Legge nome, numeri di telefono e "relations" dei contatti.',
      'Legge righe, "number" e riferimento al contatto dei preventivi.',
      'Scrive "lines[kind=bottega.shelf].ext" dei preventivi.',
      "Crea file del plugin.",
      "Legge i file del plugin.",
      'Cerca "bottega.visit".',
      'Quando arriva "sales.quote.accepted@1" riceve il riferimento al preventivo e il riferimento al contatto.',
      'Quando emette "bottega.visit.completed@1" invia "visit_id" e il riferimento al contatto.',
      'Azione "bottega.item.count@1". Rischio dichiarato: lettura.',
      'Azione "bottega.visit.send_note@1". Rischio dichiarato: invio di messaggi ai clienti.',
      "Può mandare messaggi ai clienti.",
      'Aggiunge una vista nello spazio "contact.detail.tab".',
      'Aggiunge il tipo di riga "bottega.shelf" (stampabile).',
      "Chiama POST su un indirizzo scelto all'installazione.",
      'Può raggiungere "/v1/items".',
      "Usa una credenziale tenuta dal core.",
      'Esegue "evening_reminders" alle 16:00 ogni giorno, nel fuso del sito.',
      "Un'esecuzione saltata non viene recuperata.",
      "Applica migrazioni dichiarative.",
      'Richiede le funzionalità preventivi ("sales.quotes", "^1") e ordini ("sales.orders", "^1").',
    ];
    const english = [
      'Plugin "com.example.bottega" ("1.0.0") lists "example" as its publisher. The manifest declares the following.',
      'Adds "bottega.item", "bottega.visit" and "bottega.home_visit".',
      'Reads the name, phone numbers and "relations" of contacts.',
      'Reads the line items, "number" and contact reference of quotes.',
      'Writes the "lines[kind=bottega.shelf].ext" of quotes.',
      "Creates the plugin's files.",
      "Reads the plugin's files.",
      'Searches "bottega.visit".',
      'When "sales.quote.accepted@1" arrives, receives quote reference and contact reference.',
      'When it emits "bottega.visit.completed@1", sends "visit_id" and contact reference.',
      'Action "bottega.item.count@1". Declared risk: reading.',
      'Action "bottega.visit.send_note@1". Declared risk: customer messages.',
      "Can send messages to customers.",
      'Adds a view to slot "contact.detail.tab".',
      'Adds line kind "bottega.shelf" (printable).',
      "Calls POST on an address chosen at installation.",
      'May reach "/v1/items".',
      "Uses a credential held by the core.",
      'Runs "evening_reminders" at 16:00 every day, in the site\'s time zone.',
      "A missed run is skipped.",
      "Applies declarative migrations.",
      'Requires the capabilities quotes ("sales.quotes", "^1") and orders ("sales.orders", "^1").',
    ];
    expect(result.summary.it).toBe(italian.join(" "));
    expect(result.summary.en).toBe(english.join(" "));
    expect(result.summary.it).not.toContain("catalog_token");
    expect(result.summary.en).not.toContain("catalog_token");
    const other = JSON.parse(readFileSync("fixtures/bottega.manifest.json", "utf8")) as {
      connectors: { paths: string[] }[];
    };
    other.connectors[0]?.paths.splice(0, 1, "/v1/orders");
    const changed = checkManifest(other);
    expect(changed.ok).toBe(true);
    if (!changed.ok) return;
    expect(changed.summary.it).toContain('Può raggiungere "/v1/orders".');
    expect(changed.summary.en).toContain('May reach "/v1/orders".');
    expect(changed.summary.it).not.toContain("/v1/items");
    expect(changed.summary.en).not.toContain("/v1/items");
    expect(changed.summary.it).not.toContain("catalog_token");
    expect(changed.summary.en).not.toContain("catalog_token");
    expect(result.manifest.connectors[0]?.id).toBe("catalog_feed");
    expect(result.manifest.actions[1]?.id).toBe("bottega.visit.send_note");
  });

  it("explains export, contact search, a subscription and side effects in both languages", () => {
    const result = checkManifest(
      card({
        providesCapabilities: {},
        data: {
          adds: { recordTypes: ["sales.quote"] },
          grants: [{ resource: "core.contact", op: "read", fields: ["name"] }],
          export: true,
          search: ["core.contact"],
        },
        actions: [
          {
            id: "sales.payment.charge",
            version: 1,
            risk: "money",
            effects: [
              "records.delete",
              "messaging.send",
              "sales.price.set",
              "payments.charge",
              "payments.refund",
              "external.unknown",
            ],
          },
        ],
        events: {
          subscribes: [
            { id: "sales.quote.accepted", version: 1, fields: ["quote_id", "contact_id"] },
          ],
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const italian = [
      'Il plugin "com.weft.vendite" ("0.1.0") dichiara come editore "weft". Il manifesto dichiara quanto segue.',
      "Aggiunge preventivi.",
      "Legge nome dei contatti.",
      "Esporta dati.",
      "Cerca i contatti.",
      'Quando arriva "sales.quote.accepted@1" riceve il riferimento al preventivo e il riferimento al contatto.',
      'Azione "sales.payment.charge@1". Rischio dichiarato: denaro o effetti esterni ad alto rischio.',
      "Può cancellare record.",
      "Può mandare messaggi ai clienti.",
      "Può cambiare i prezzi.",
      "Può addebitare un pagamento.",
      "Può rimborsare un pagamento.",
      "Può chiamare un servizio esterno.",
    ];
    const english = [
      'Plugin "com.weft.vendite" ("0.1.0") lists "weft" as its publisher. The manifest declares the following.',
      "Adds quotes.",
      "Reads the name of contacts.",
      "Exports data.",
      "Searches contacts.",
      'When "sales.quote.accepted@1" arrives, receives quote reference and contact reference.',
      'Action "sales.payment.charge@1". Declared risk: money or high-risk external effects.',
      "Can delete records.",
      "Can send messages to customers.",
      "Can change prices.",
      "Can charge a payment.",
      "Can refund a payment.",
      "Can call an external service.",
    ];
    for (const sentence of italian) expect(result.summary.it).toContain(sentence);
    for (const sentence of english) expect(result.summary.en).toContain(sentence);
    expect(result.summary.it).toBe(italian.join(" "));
    expect(result.summary.en).toBe(english.join(" "));
    expect(result.summary.en).not.toContain("Requests no write grants");
    expect(result.summary.it).not.toContain("Nessun permesso di scrittura");

    const byRisk = checkManifest(
      card({
        actions: [
          {
            id: "sales.note.send",
            version: 1,
            risk: "customer_message",
            effects: ["records.write"],
          },
        ],
      }),
    );
    expect(byRisk.ok).toBe(true);
    if (!byRisk.ok) return;
    expect(byRisk.summary.it).toContain("Rischio dichiarato: invio di messaggi ai clienti.");
    expect(byRisk.summary.en).toContain("Declared risk: customer messages.");
    expect(byRisk.summary.it).not.toContain("cancellare record");
  });

  it("rejects a framed view, an unknown property and a getter", () => {
    const framed = checkManifest(
      card({
        ui: [{ slot: "contact.detail.tab", kind: "frame", view: "./ui/index.html" }],
      }),
    );
    expect(framed.ok).toBe(false);
    if (framed.ok) return;
    expect(framed.issues).toEqual([{ code: "value", path: "manifest.ui[0].kind" }]);

    const extra = checkManifest({ ...card(), theme: "dark" });
    expect(extra.ok).toBe(false);

    let called = false;
    const grant: Record<string, unknown> = { op: "read", fields: ["name"] };
    Object.defineProperty(grant, "resource", {
      enumerable: true,
      get() {
        called = true;
        return "core.contact";
      },
    });
    const sneaky = checkManifest(
      card({
        data: { grants: [grant], export: false, search: [] },
      }),
    );
    expect(called).toBe(false);
    expect(sneaky.ok).toBe(false);
  });
});

describe("checkManifestJson", () => {
  it("bounds UTF-8 text and nesting and refuses duplicate JSON keys", () => {
    const raw = JSON.stringify(card());
    expect(checkManifestJson(raw.padEnd(131_072)).ok).toBe(true);
    expect(checkManifestJson(raw.padEnd(131_073))).toMatchObject({
      issues: [{ code: "size", path: "manifest" }],
    });
    const prefix = ' "';
    const utf8 = `${prefix + "é".repeat(65_534)}" `;
    expect(Buffer.byteLength(utf8)).toBe(131_072);
    expect(checkManifestJson(utf8)).toMatchObject({ issues: [{ code: "type", path: "manifest" }] });
    expect(checkManifestJson(`${utf8} `)).toMatchObject({ issues: [{ code: "size" }] });
    const nest = (depth: number) => `${"[".repeat(depth)}0${"]".repeat(depth)}`;
    expect(checkManifestJson(nest(8))).toMatchObject({ issues: [{ code: "type" }] });
    expect(checkManifestJson(nest(9))).toMatchObject({ issues: [{ code: "depth" }] });
    expect(
      checkManifestJson(raw.replace('"format":2', '"format":1,"f\\u006frmat":2')),
    ).toMatchObject({
      issues: [{ code: "duplicate_key", path: "manifest" }],
    });
    expect(checkManifestJson('{"a":"\\"{]}","b":{"a":"x"}}')).toMatchObject({
      issues: [{ code: "unknown_property", path: "manifest" }],
    });
    expect(checkManifestJson('{"a":"unclosed')).toMatchObject({ issues: [{ code: "json" }] });
  });

  it("does not execute proxies, accessors or inherited data", () => {
    const trap = () => {
      throw new Error("untrusted code ran");
    };
    const raw = card();
    const objectProxy = new Proxy(raw, {
      ownKeys: trap,
      getPrototypeOf: trap,
      getOwnPropertyDescriptor: trap,
    });
    expect(checkManifest(objectProxy)).toMatchObject({
      issues: [{ code: "plain_value", path: "manifest" }],
    });
    const extraArrayKeys = Object.assign(
      [{ id: "test.action", version: 1, risk: "read", effects: [] }],
      { extra: true },
    );
    expect(checkManifest(card({ actions: extraArrayKeys }))).toMatchObject({
      issues: [{ code: "plain_value", path: "manifest.actions" }],
    });
    const proxy = Proxy.revocable([], {});
    proxy.revoke();
    expect(checkManifest(card({ actions: proxy.proxy }))).toMatchObject({
      issues: [{ code: "plain_value", path: "manifest.actions" }],
    });
    const array = Object.defineProperty([{}], "0", { get: trap });
    expect(checkManifest(card({ actions: array }))).toMatchObject({
      issues: [{ code: "plain_value", path: "manifest.actions[0]" }],
    });
    expect(checkManifest(Object.create(card()))).toMatchObject({
      issues: [{ code: "plain_value", path: "manifest" }],
    });
    expect(checkManifest(card({ actions: Array(4_294_967_295) }))).toMatchObject({
      issues: [{ code: "length", path: "manifest.actions" }],
    });
    expect(checkManifest(card({ "\u001b[31m": true }))).toMatchObject({
      errors: ["[unknown_property] manifest: Unknown property."],
    });
  });
});

it("returns a deeply frozen manifest independent of the caller's card", () => {
  const raw = JSON.parse(readFileSync("fixtures/vendite.manifest.json", "utf8"));
  const result = checkManifest(raw);
  if (!result.ok) throw new Error("Vendite fixture refused");
  raw.data.grants[0].fields[0] = "changed";
  expect(result.manifest.data.grants[0]).toMatchObject({ fields: ["name", "phone"] });
  for (const value of [
    result.manifest,
    result.manifest.data,
    result.manifest.data.grants,
    result.manifest.data.grants[0],
    result.manifest.actions[0]?.calls,
  ])
    expect(Object.isFrozen(value)).toBe(true);
  expect(Reflect.set(result.manifest.data, "export", true)).toBe(false);
});

it("explains risky actions, distinct versioned calls and the line kind of a view", () => {
  const result = checkManifest(
    card({
      data: {
        adds: { lineKinds: [{ key: "test.line", schema: "./line.json", printable: false }] },
        grants: [{ resource: "core.contact", op: "read", fields: ["name"] }],
        export: false,
        search: [],
      },
      actions: [
        {
          id: "test.prepare",
          version: 1,
          risk: "money",
          effects: [],
          calls: ["core.contact.deleted@1"],
        },
        {
          id: "test.charge",
          version: 2,
          risk: "money",
          effects: ["payments.charge"],
          calls: ["core.contact.deleted@1", "core.contact.read@1"],
        },
      ],
      ui: [
        {
          slot: "contact.detail.tab",
          kind: "declarative",
          view: "./view.json",
          lineKind: "test.line",
        },
      ],
    }),
  );
  if (!result.ok) throw new Error("Risk summary card refused");
  expect(result.summary.it).toContain(
    'Azione "test.prepare@1". Rischio dichiarato: denaro o effetti esterni ad alto rischio.',
  );
  expect(result.summary.en).toContain(
    'Action "test.charge@2". Declared risk: money or high-risk external effects.',
  );
  expect(result.summary.it.match(/core\.contact\.deleted@1/g)).toHaveLength(1);
  expect(result.summary.en).toContain(
    'Calls core actions "core.contact.deleted@1" and "core.contact.read@1".',
  );
  expect(result.summary.it).toContain(
    'Aggiunge una vista nello spazio "contact.detail.tab" per il tipo di riga "test.line".',
  );
  expect(result.summary.en).toContain('Adds line kind "test.line" (no printing declared).');
  expect(result.summary.en).toContain("Can charge a payment.");
  expect(result.summary.en).not.toContain("Requests no write grants");
});

it("labels only core-prefixed calls as core actions", () => {
  const result = checkManifest(
    card({
      actions: [
        {
          id: "test.availability",
          version: 1,
          risk: "read",
          effects: [],
          calls: ["core.contact.read@1", "sales.quote.approve@2"],
        },
      ],
    }),
  );
  if (!result.ok) throw new Error("Action reference card refused");
  expect(result.summary.en).toContain(
    'Calls core actions "core.contact.read@1". Calls actions "sales.quote.approve@2".',
  );
  expect(result.summary.it).toContain(
    'Chiama le azioni del core "core.contact.read@1". Chiama le azioni "sales.quote.approve@2".',
  );
});

it("spells out repeating weekdays and months and skips missing calendar dates", () => {
  for (const [schedule, en, it] of [
    ["0 3 * 6 *", "at 03:00 every day in June", "alle 03:00 ogni giorno a giugno"],
    ["0 3 * * 1", "at 03:00 every Monday", "alle 03:00 ogni lunedì"],
    [
      "* 3 * * *",
      "every minute from 03:00 to 03:59 every day",
      "ogni minuto dalle 03:00 alle 03:59 ogni giorno",
    ],
    [
      "0 3 31 * *",
      "at 03:00 on day 31 of the month when that date exists",
      "alle 03:00 il giorno 31 del mese quando quella data esiste",
    ],
    [
      "0 3 29 2 *",
      "at 03:00 on day 29 of the month in February when that date exists",
      "alle 03:00 il giorno 29 del mese a febbraio quando quella data esiste",
    ],
  ] as const) {
    const result = checkManifest(
      card({
        jobs: [{ id: "reminder", schedule, timezone: "site", misfire: "skip" }],
      }),
    );
    if (!result.ok) throw new Error(`Schedule refused: ${schedule}`);
    expect(result.summary.en).toContain(`Runs "reminder" ${en}, in the site's time zone.`);
    expect(result.summary.it).toContain(`Esegue "reminder" ${it}, nel fuso del sito.`);
  }
});

it("describes declared host syntax separately from network checks", () => {
  for (const baseUrl of [
    "https://127.0.0.1.example.test",
    "https://device.example.lan",
    "https://xn--bcher-kva.example.test",
  ]) {
    const result = checkManifest(
      card({
        connectors: [
          {
            id: "feed",
            baseUrl,
            methods: ["GET"],
            paths: ["/items"],
            secretRef: "ref",
            maxBodyKb: 1,
          },
        ],
      }),
    );
    if (!result.ok) throw new Error("Syntactically valid host refused");
    expect(result.summary.it).toContain(
      `Chiama GET su "${baseUrl}". Il manifesto dichiara il nome host. Una connessione richiede una verifica separata degli indirizzi di rete.`,
    );
    expect(result.summary.en).toContain(
      `Calls GET on "${baseUrl}". The manifest declares the host name. A connection requires a separate network address check.`,
    );
  }
});

it("keeps all effects alongside each action's declared risk", () => {
  const result = checkManifest(
    card({
      actions: [
        { id: "test.remove", version: 1, risk: "delete", effects: ["messaging.send"] },
        {
          id: "test.reprice",
          version: 1,
          risk: "pricing",
          effects: ["messaging.send", "records.delete", "sales.price.set"],
        },
      ],
    }),
  );
  if (!result.ok) throw new Error("Mixed risk card refused");
  expect(result.summary.en).toContain(
    'Action "test.remove@1". Declared risk: deletion. Can send messages to customers. Action "test.reprice@1". Declared risk: price changes. Can send messages to customers. Can delete records. Can change prices.',
  );
  expect(result.summary.it).toContain(
    'Azione "test.remove@1". Rischio dichiarato: cancellazione. Può mandare messaggi ai clienti. Azione "test.reprice@1". Rischio dichiarato: modifica dei prezzi. Può mandare messaggi ai clienti. Può cancellare record. Può cambiare i prezzi.',
  );
});

it("links view button actions to declared plugin actions and rejects duplicate field names", () => {
  const interactiveView = (action: string, extraFields: object[] = []) => ({
    slot: "contact.detail.tab",
    kind: "declarative",
    view: "./views/form.json",
    content: {
      title: { en: "Shelf", it: "Scaffale" },
      messages: {
        en: { note: "Note", save: "Save" },
        it: { note: "Nota", save: "Salva" },
      },
      blocks: [
        { component: "field", input: "text", name: "note", label: "note", required: true },
        ...extraFields,
        { component: "button", label: "save", variant: "primary", submit: true, action },
      ],
    },
  });

  const accepted = checkManifest(
    card({
      actions: [
        {
          id: "bottega.shelf.save",
          version: 1,
          risk: "internal_write",
          effects: ["records.write"],
        },
      ],
      ui: [interactiveView("bottega.shelf.save@1")],
    }),
  );
  expect(accepted.ok).toBe(true);

  const missingAction = checkManifest(
    card({
      actions: [
        {
          id: "bottega.shelf.save",
          version: 1,
          risk: "internal_write",
          effects: ["records.write"],
        },
      ],
      ui: [interactiveView("bottega.shelf.save@2")],
    }),
  );
  expect(missingAction.ok).toBe(false);
  if (!missingAction.ok) {
    expect(missingAction.issues).toEqual([
      { code: "reference", path: "manifest.ui[0].content.blocks[1].action" },
    ]);
  }

  const duplicateField = checkManifest(
    card({
      actions: [
        {
          id: "bottega.shelf.save",
          version: 1,
          risk: "internal_write",
          effects: ["records.write"],
        },
      ],
      ui: [
        interactiveView("bottega.shelf.save@1", [
          { component: "field", input: "text", name: "note", label: "note" },
        ]),
      ],
    }),
  );
  expect(duplicateField.ok).toBe(false);
  if (!duplicateField.ok) {
    expect(duplicateField.issues).toEqual([
      { code: "duplicate", path: "manifest.ui[0].content.blocks[1].name" },
    ]);
  }
});

it("checks temporal filters against the declaring plugin namespace", () => {
  const plugin = "com.weft.vendite";
  const valid = { kind: "meeting", plugin, type: "repair", line: "north" };
  const check = (triggerFilter: unknown, triggerKind = "before_appointment") =>
    checkStoredManifest(
      card({
        data: {
          grants: [],
          export: false,
          search: [],
          adds: { sequenceTypes: ["repair"], sequenceLines: ["north"] },
        },
        actions: [],
        events: {},
        ui: [],
        sequenceTriggers: [{ triggerKind, triggerFilter }],
      }),
    ).ok;
  expect(check(valid)).toBe(true);
  expect(check({ kind: "ticket", outcome: "resolved" }, "after_activity")).toBe(true);
  for (const filter of [
    {},
    null,
    { kind: "unknown" },
    { kind: "task" },
    { outcome: "resolved" },
    { type: "repair" },
    { ...valid, type: "other" },
    { ...valid, line: "south" },
    { ...valid, plugin: "com.example.other" },
    { ...valid, extra: true },
  ])
    expect(check(filter)).toBe(false);
  expect(check(valid, "manual")).toBe(false);
});

it("admits model blocks only in contact views", () => {
  const messages = { title: "Model", desc: "Description", empty: "Empty" };
  const view = {
    kind: "declarative",
    view: "./model.json",
    content: {
      title: { it: "Figura", en: "Model" },
      messages: { it: messages, en: messages },
      blocks: [
        { component: "model", label: "title", description: "desc", empty: "empty", format: "obj" },
      ],
    },
  };
  for (const slot of ["contact.detail.tab", "app.menu"]) {
    expect(checkManifestJson(JSON.stringify(card({ ui: [{ ...view, slot }] }))).ok).toBe(
      slot === "contact.detail.tab",
    );
  }
});
