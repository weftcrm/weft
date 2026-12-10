// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_ACTION_VERSION, parseActionRef } from "./index.ts";
import { checkManifest } from "./validate.ts";

const VENDITE_IT = "Aggiunge preventivi e ordini. Legge nome e telefono dei contatti.";
const VENDITE_EN = "Adds quotes and orders. Reads the name and phone of contacts.";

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
    expect(result.errors.some((error) => error.includes('"*" is not a field'))).toBe(true);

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
    expect(nested.errors.some((error) => error.includes('"*" is not a field'))).toBe(true);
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
    expect(twice.errors.some((error) => error.includes("one grant per operation"))).toBe(true);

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
    expect(byPlugin.errors.some((error) => error.includes("not the plugin id"))).toBe(true);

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
    expect(rejected.errors.some((error) => error.includes('"<id>@<version>"'))).toBe(true);
  });

  it("accepts the fictional Bottega card when the view is declarative", () => {
    const raw = JSON.parse(readFileSync("fixtures/bottega.manifest.json", "utf8")) as unknown;
    const result = checkManifest(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const italian = [
      "Aggiunge bottega.item, bottega.visit e bottega.home_visit.",
      "Legge nome, telefono e relations dei contatti.",
      "Legge lines, number e contact_id di sales.quote.",
      "Scrive lines[kind=bottega.shelf].ext di sales.quote.",
      "Crea file del plugin.",
      "Legge i file del plugin.",
      "Cerca bottega.visit.",
      "Quando arriva sales.quote.accepted riceve quote_id e contact_id.",
      "Quando emette bottega.visit.completed invia visit_id e contact_id.",
      "Può mandare messaggi ai clienti.",
      "Chiama POST su un indirizzo scelto all'installazione.",
      "Può raggiungere /v1/items.",
      "Usa una credenziale tenuta dal core.",
      "Esegue evening_reminders con orario 0 16 * * *, nel fuso del sito.",
      "Se manca l'orario, salta.",
      "Applica migrazioni dichiarative.",
    ];
    const english = [
      "Adds bottega.item, bottega.visit and bottega.home_visit.",
      "Reads the name, phone and relations of contacts.",
      "Reads the lines, number and contact_id of sales.quote.",
      "Writes the lines[kind=bottega.shelf].ext of sales.quote.",
      "Creates the plugin's files.",
      "Reads the plugin's files.",
      "Searches bottega.visit.",
      "When sales.quote.accepted arrives, receives quote_id and contact_id.",
      "When it emits bottega.visit.completed, sends visit_id and contact_id.",
      "Can send messages to customers.",
      "Calls POST on an address chosen at installation.",
      "May reach /v1/items.",
      "Uses a credential held by the core.",
      "Runs evening_reminders on schedule 0 16 * * *, in the site's time zone.",
      "A missed run is skipped.",
      "Applies declarative migrations.",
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
    expect(changed.summary.it).toContain("Può raggiungere /v1/orders.");
    expect(changed.summary.en).toContain("May reach /v1/orders.");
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
      "Aggiunge preventivi.",
      "Esporta dati.",
      "Cerca i contatti.",
      "Quando arriva sales.quote.accepted riceve quote_id e contact_id.",
      "Può cancellare record.",
      "Può mandare messaggi ai clienti.",
      "Può cambiare i prezzi.",
      "Può addebitare un pagamento.",
      "Può rimborsare un pagamento.",
      "Può chiamare un servizio esterno.",
    ];
    const english = [
      "Adds quotes.",
      "Exports data.",
      "Searches contacts.",
      "When sales.quote.accepted arrives, receives quote_id and contact_id.",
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
    expect(byRisk.summary.it).toContain("Può mandare messaggi ai clienti.");
    expect(byRisk.summary.en).toContain("Can send messages to customers.");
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
    expect(framed.errors.some((error) => error.includes("framed UI is not admitted"))).toBe(true);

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
