// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkManifestJson, MAX_ACTION_VERSION, parseActionRef, summarize } from "./index.ts";
import { checkManifest } from "./validate.ts";

const VENDITE_IT =
  'Il plugin dichiara quanto segue. Aggiunge preventivi e ordini. Legge nome e telefono dei contatti. Crea preventivi con accesso a riferimento al contatto e righe. Quando emette l\'evento di bozza del preventivo ("sales.quote.drafted@1") invia riferimento al preventivo. Dichiara azioni che scrivono record. Offre le funzionalità "sales.quotes" ("1") e "sales.orders" ("1").';
const VENDITE_EN =
  'The plugin declares the following. Adds quotes and orders. Reads the name and phone of contacts. Creates quotes with access to contact reference and line items. When it emits the quote drafted event ("sales.quote.drafted@1"), sends quote reference. Declares actions that write records. Provides the capabilities "sales.quotes" ("1") and "sales.orders" ("1").';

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
      { code: "capability", path: "manifest.requiresCapabilities" },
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
      "Il plugin dichiara quanto segue.",
      'Aggiunge "bottega.item", "bottega.visit" e "bottega.home_visit".',
      'Legge nome, numeri di telefono e "relations" dei contatti.',
      'Legge righe, "number" e riferimento al contatto dei preventivi.',
      'Scrive "lines[kind=bottega.shelf].ext" dei preventivi.',
      "Crea file del plugin.",
      "Legge i file del plugin.",
      'Cerca "bottega.visit".',
      'Quando arriva "sales.quote.accepted@1" riceve riferimento al preventivo e riferimento al contatto.',
      'Quando emette "bottega.visit.completed@1" invia "visit_id" e riferimento al contatto.',
      "Può mandare messaggi ai clienti.",
      "Chiama POST su un indirizzo scelto all'installazione.",
      'Può raggiungere "/v1/items".',
      "Usa una credenziale tenuta dal core.",
      'Esegue "evening_reminders" con orario "0 16 15 6 1", nel fuso del sito.',
      "Se manca l'orario, salta.",
      "Applica migrazioni dichiarative.",
      'Richiede le funzionalità "sales.quotes" ("^1") e "sales.orders" ("^1").',
      'Offre le funzionalità "bottega.shelves" ("1.0").',
    ];
    const english = [
      "The plugin declares the following.",
      'Adds "bottega.item", "bottega.visit" and "bottega.home_visit".',
      'Reads the name, phone numbers and "relations" of contacts.',
      'Reads the line items, "number" and contact reference of quotes.',
      'Writes the "lines[kind=bottega.shelf].ext" of quotes.',
      "Creates the plugin's files.",
      "Reads the plugin's files.",
      'Searches "bottega.visit".',
      'When "sales.quote.accepted@1" arrives, receives quote reference and contact reference.',
      'When it emits "bottega.visit.completed@1", sends "visit_id" and contact reference.',
      "Can send messages to customers.",
      "Calls POST on an address chosen at installation.",
      'May reach "/v1/items".',
      "Uses a credential held by the core.",
      'Runs "evening_reminders" on schedule "0 16 15 6 1", in the site\'s time zone.',
      "A missed run is skipped.",
      "Applies declarative migrations.",
      'Requires the capabilities "sales.quotes" ("^1") and "sales.orders" ("^1").',
      'Provides the capabilities "bottega.shelves" ("1.0").',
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
          grants: [],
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
      "Il plugin dichiara quanto segue.",
      "Aggiunge preventivi.",
      "Esporta dati.",
      "Cerca i contatti.",
      'Quando arriva "sales.quote.accepted@1" riceve riferimento al preventivo e riferimento al contatto.',
      "Può cancellare record.",
      "Può mandare messaggi ai clienti.",
      "Può cambiare i prezzi.",
      "Può addebitare un pagamento.",
      "Può rimborsare un pagamento.",
      "Può chiamare un servizio esterno.",
      "Nessun permesso di scrittura richiesto.",
    ];
    const english = [
      "The plugin declares the following.",
      "Adds quotes.",
      "Exports data.",
      "Searches contacts.",
      'When "sales.quote.accepted@1" arrives, receives quote reference and contact reference.',
      "Can delete records.",
      "Can send messages to customers.",
      "Can change prices.",
      "Can charge a payment.",
      "Can refund a payment.",
      "Can call an external service.",
      "Requests no write grants.",
    ];
    for (const sentence of italian) expect(result.summary.it).toContain(sentence);
    for (const sentence of english) expect(result.summary.en).toContain(sentence);
    expect(result.summary.it).toBe(italian.join(" "));
    expect(result.summary.en).toBe(english.join(" "));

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
    expect(byRisk.summary.it).toContain(
      "Dichiara un'azione a rischio di invio di messaggi ai clienti.",
    );
    expect(byRisk.summary.en).toContain("Declares an action with customer messaging risk.");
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
    expect(checkManifestJson(raw.padEnd(65_536)).ok).toBe(true);
    expect(checkManifestJson(raw.padEnd(65_537))).toMatchObject({
      issues: [{ code: "size", path: "manifest" }],
    });
    const prefix = ' "';
    const utf8 = `${prefix + "é".repeat(32_766)}" `;
    expect(Buffer.byteLength(utf8)).toBe(65_536);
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
