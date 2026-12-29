// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// Settings, Plugins: each plugin in words, by the work of the shop, with a fault above the rest.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { listedOfficialPlugins, type PluginInstallation } from "@weft/core";
import { checkManifest, PLUGIN_WORKS, type PluginManifest } from "@weft/plugin-manifest";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  dataSentences,
  officialEntry,
  pluginFaults,
  pluginWords,
} from "../app/settings/plugin-words";
import { PluginsSection } from "../app/settings/plugins";
import { LOCALES, type Locale } from "../i18n/locale";
import en from "../i18n/messages/en.json";
import it_ from "../i18n/messages/it.json";
import { translator } from "../i18n/translate";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));

const ROOT = join(import.meta.dirname, "../../../plugins");
const cards = new Map<string, PluginManifest>();
for (const { id, folder } of listedOfficialPlugins()) {
  const checked = checkManifest(
    JSON.parse(await readFile(join(ROOT, folder, "release/manifest.json"), "utf8")),
  );
  if (!checked.ok) throw new Error(folder);
  cards.set(id, checked.manifest);
}
const cardOf = (id: string) => {
  const card = cards.get(id);
  if (!card) throw new Error(id);
  return card;
};
const SALUTI = "com.example.saluti";
const SALES = "com.weft.vendite";
const official = (id: string, rest: Partial<PluginInstallation> = {}): PluginInstallation => {
  const card = cardOf(id);
  return {
    plugin_id: id,
    version: card.version,
    publisher: card.publisher,
    state: "enabled",
    retain_until: null,
    card,
    ...rest,
  };
};
const ABOUT = {
  name: { en: "Workshop board", it: "Lavagna del laboratorio" },
  description: { en: "Shows what is on the bench.", it: "Mostra che cosa è sul banco." },
} as const;
const EMPTY = {
  ...cardOf(SALUTI),
  id: "com.example.board",
  publisher: "bottega",
  data: { adds: { recordTypes: [], lineKinds: [] }, grants: [], export: false, search: [] },
  actions: [],
  events: { emits: [], subscribes: [] },
  jobs: [],
  connectors: [],
  ui: [],
} as unknown as PluginManifest;
const other = (
  rest: Partial<PluginInstallation> = {},
  card: Partial<PluginManifest> = {},
): PluginInstallation => ({
  plugin_id: "com.example.board",
  version: "2.0.0",
  publisher: "bottega",
  state: "enabled",
  retain_until: null,
  card: { ...EMPTY, ...card },
  ...rest,
});
const PACKAGE = {
  publisher_key: "a".repeat(64),
  package_digest: "b".repeat(64),
  review_mode: "automatic",
} as unknown as NonNullable<PluginInstallation["privatePackage"]>;

type Props = Parameters<typeof PluginsSection>[0];
const show = (
  plugins: readonly PluginInstallation[],
  rest: Partial<Props> = {},
  locale: Locale = "en",
) => {
  document.body.innerHTML = renderToStaticMarkup(
    <PluginsSection
      t={translator(locale)}
      locale={locale}
      plugins={plugins}
      failures={[]}
      screenless={[]}
      documents={new Map()}
      barrier="barrier_ready"
      answer={undefined}
      issue={undefined}
      {...rest}
    />,
  );
  return document.body;
};
const texts = (selector: string, from: ParentNode = document) =>
  [...from.querySelectorAll(selector)].map((node) => node.textContent);
const item = (name: string) => {
  const found = [...document.querySelectorAll(".plugin-item")].find((each) =>
    each.querySelector("h4")?.textContent?.includes(name),
  );
  if (!found) throw new Error(`No item for ${name}`);
  return found;
};
const visible = (node: Element) => {
  const copy = node.cloneNode(true) as Element;
  for (const details of copy.querySelectorAll("details")) details.remove();
  return copy.textContent ?? "";
};

describe("the words of the plugins", () => {
  it("shows recovery steps for managed evidence and keeps the local messages in both languages", () => {
    try {
      for (const locale of LOCALES) {
        const t = translator(locale);
        for (const barrier of [
          "barrier_report_missing",
          "barrier_report_tampered",
          "barrier_report_mismatch",
          "barrier_report_stale",
          "barrier_report_failed",
        ] as const) {
          const status = () =>
            show([], { barrier }, locale).querySelector(".plugin-status")?.textContent;
          vi.stubEnv("WEFT_PLUGIN_BARRIER_MODE", undefined);
          expect(status()).toBe(t(`settings.plugins.${barrier}`));
          vi.stubEnv("WEFT_PLUGIN_BARRIER_MODE", "managed");
          const message = status();
          expect(message).toBe(t(`settings.plugins.managed.${barrier}`));
          if (barrier === "barrier_report_stale" || barrier === "barrier_report_failed")
            expect(message?.toLowerCase()).toContain(
              locale === "it" ? "richiedi un nuovo rapporto" : "request a new report",
            );
        }
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("has a name, a sentence and a fault for every official plugin, in both languages", () => {
    const folders = listedOfficialPlugins().map(({ folder }) => folder);
    const wanted = folders
      .flatMap((folder) => ["does", "name", "stops"].map((part) => `${folder}.${part}`))
      .sort();
    for (const messages of [en, it_] as Record<string, string>[]) {
      const prefix = "settings.plugins.official.";
      expect(
        Object.keys(messages)
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length))
          .sort(),
      ).toEqual(wanted);
      for (const key of wanted) expect(messages[prefix + key]).not.toMatch(/com\.|undefined|^$/);
    }
    for (const { work, folder } of listedOfficialPlugins())
      expect(PLUGIN_WORKS, folder).toContain(work);
  });

  it("gives the words of Weft only to a plugin of this release", () => {
    expect(officialEntry(official(SALUTI))?.folder).toBe("saluti");
    expect(officialEntry(official(SALUTI, { publisher: "other" }))).toBeUndefined();
    expect(officialEntry(official(SALUTI, { privatePackage: PACKAGE }))).toBeUndefined();
    const words = pluginWords(other({}, { about: ABOUT }), "it", translator("it"));
    expect(words).toEqual({
      publisher: "bottega",
      work: "other",
      name: "Lavagna del laboratorio",
      does: "Mostra che cosa è sul banco.",
    });
    expect(pluginWords(other(), "it", translator("it"))).toEqual({
      publisher: "bottega",
      work: "other",
      name: "com.example.board",
    });
  });

  it("puts first the fault to solve first, and finds none in a removed plugin", () => {
    const issue = { code: "invalid_json", path: "manifest" } as unknown as NonNullable<
      PluginInstallation["manifestIssue"]
    >;
    const { card: _card, ...bare } = other();
    const broken = { ...bare, manifestIssue: issue };
    const id = broken.plugin_id;
    expect(pluginFaults(broken, [id], [id])).toEqual(["card", "files", "screens"]);
    expect(pluginFaults({ ...broken, privatePackage: PACKAGE }, [id], [])).toEqual([
      "card",
      "package",
    ]);
    expect(pluginFaults(official(SALUTI, { version: "0.0.1" }), [SALUTI], [])[0]).toBe("release");
    expect(pluginFaults({ ...broken, state: "uninstalled_retained" }, [id], [id])).toEqual([]);
    expect(pluginFaults(official(SALUTI), [], [])).toEqual([]);
  });
});

describe("what a plugin may read and write", () => {
  const say = (card: PluginManifest | undefined, entry?: ReturnType<typeof officialEntry>) =>
    dataSentences(card, entry, "en", translator("en")).join(" ");

  it("says what the package declares", () => {
    expect(say(cardOf(SALUTI), officialEntry(official(SALUTI)))).toBe(
      "Reads contacts and its own records. Writes its own records.",
    );
  });

  it("never says that an official plugin asks for nothing", () => {
    for (const { id, folder } of listedOfficialPlugins()) {
      const text = say(cardOf(id), officialEntry(official(id)));
      expect(text, folder).not.toContain(en["settings.plugins.data.nothing"]);
      expect(text, folder).not.toContain(en["settings.plugins.data.unlisted"]);
      const tax = folder.startsWith("tax-");
      if (tax) expect(text, folder).toBe(en["settings.plugins.data.tax"]);
      else expect(text, folder).toMatch(/^Reads /);
    }
    expect(say(cardOf("com.weft.sms"), officialEntry(official("com.weft.sms")))).toBe(
      "Reads contacts, requests to receive no more messages, messages with customers, and its own records. Writes messages with customers, requests to receive no more messages, and its own records. Exchanges data with gateway.seven.io.",
    );
  });

  it("shows the lists of the release only for an installed card of that release", () => {
    const card = cardOf(SALES);
    const entry = officialEntry(official(SALES));
    const { touches: _touches, ...data } = card.data;
    // The card from before the lists is the same release, so its code is the one of the lists.
    expect(say({ ...card, data }, entry)).toBe(say(card, entry));
    const older = say({ ...card, data: { ...data, grants: [] } }, entry);
    expect(older).toContain(en["settings.plugins.data.partial"]);
    expect(older).not.toContain("documents about people");
    const sms = cardOf("com.weft.sms");
    const { touches, ...rest } = sms.data;
    const otherLists = { ...touches, reads: ["deals"] } as typeof touches;
    const smsEntry = officialEntry(official("com.weft.sms"));
    expect(say({ ...sms, version: "0.0.1", data: rest }, smsEntry)).toContain(
      en["settings.plugins.data.unlisted"],
    );
    expect(
      say({ ...sms, data: { ...rest, ...(otherLists && { touches: otherLists }) } }, smsEntry),
    ).toBe(say(sms, smsEntry));
  });

  it("keeps what another author states apart from the rights", () => {
    const touches = { reads: ["contacts"], writes: ["own"], outside: ["https://api.example.test"] };
    const grants = [{ resource: "core.contact", op: "read", fields: ["name"] }];
    const card = (more: object) =>
      ({ ...EMPTY, data: { ...EMPTY.data, ...more } }) as unknown as PluginManifest;
    const stated =
      "Its author states, and Weft does not check it: “Reads contacts. Writes its own records. Exchanges data with api.example.test.”";
    expect(say(card({ touches, grants }))).toBe(`Reads contacts. ${stated}`);
    expect(say(card({ touches }))).toBe(`${en["settings.plugins.data.nothing"]} ${stated}`);
  });

  it("says nothing is asked only for a card with nothing in it", () => {
    expect(say(EMPTY)).toBe(en["settings.plugins.data.nothing"]);
    expect(say(undefined)).toBe(en["settings.plugins.data.unknown"]);
    const action = { id: "board.go", version: 1, risk: "read", effects: [], calls: [] };
    const acts = (more: object) =>
      say({ ...EMPTY, actions: [{ ...action, ...more }] } as unknown as PluginManifest);
    expect(acts({})).toBe(en["settings.plugins.data.details"]);
    expect(acts({ effects: ["records.read"] })).toBe("Reads other data, listed in the details.");
    expect(acts({ effects: ["records.write"] })).toBe("Writes other data, listed in the details.");
    expect(acts({ effects: ["external.unknown"] })).toContain("an external service");
    expect(acts({ effects: ["messaging.send"] })).toBe(en["settings.plugins.data.messages"]);
    expect(acts({ calls: ["sales.quote.read@1", "sales.order.create@1"] })).toBe(
      "Reads quotes. Writes orders.",
    );
    const grant = { resource: "somebody.secret", op: "read", fields: ["value"] };
    expect(
      say({ ...EMPTY, data: { ...EMPTY.data, grants: [grant] } } as unknown as PluginManifest),
    ).toBe("Reads other data, listed in the details.");
  });
});

describe("the page of the plugins", () => {
  it("groups by work, with the technical name only in the details", () => {
    show([official(SALES), official("com.weft.conversations"), other({}, { about: ABOUT })]);
    expect(texts(".plugins__group > h3")).toEqual([
      "Answer customers",
      "Sell",
      "Other work",
      "Add a plugin",
    ]);
    for (const name of ["Sales", "Conversations", "Workshop board"]) {
      expect(visible(item(name))).not.toMatch(/com\.(weft|example)\./);
      expect(item(name).querySelector("details:not([open]) dl code")?.textContent).toMatch(
        /^com\./,
      );
    }
    expect(texts(".plugins__head > p")).toEqual(["3 on, out of 3"]);
  });

  it("marks the words of another author, as plain text, and makes up none", () => {
    const loud = {
      name: { en: "<b>Board</b>", it: "Lavagna" },
      description: { en: "<img src=x>", it: "Banco" },
    };
    show([other({}, { about: loud })]);
    expect(item("<b>Board</b>").querySelector("h4 b, img")).toBeNull();
    expect(visible(item("<b>Board</b>"))).toContain("Written by bottega, not by Weft.");
    show([other()]);
    expect(visible(item("com.example.board"))).toContain(en["settings.plugins.unnamed"]);
    show([official(SALUTI)]);
    expect(visible(item("Saluti"))).not.toContain("not by Weft");
  });

  it("gives the publisher on the first line of a plugin that takes an official name", () => {
    const name = { en: en["settings.plugins.official.vendite.name"], it: "Vendite" };
    const copy = other({ state: "disabled" }, { about: { ...ABOUT, name, work: "sell" } });
    for (const failures of [[], [copy.plugin_id]]) {
      show([copy], { failures });
      const first = item(name.en).querySelector(".plugin-item__text")?.firstElementChild;
      expect(first?.textContent).toContain("Written by bottega, not by Weft.");
      const button = item(name.en).querySelector("button[value=enable]");
      const said = (button?.getAttribute("aria-describedby") ?? "").split(" ");
      expect(said.map((id) => document.getElementById(id)?.textContent).join(" ")).toContain(
        "Written by bottega",
      );
    }
    const sales = [
      { plugin: SALES, offers: [], bound: [], may_bind: false, dependants: [copy.plugin_id] },
    ] as unknown as NonNullable<Props["sales"]>;
    show([official(SALES), copy], { sales });
    expect(document.querySelector(".plugin-item .form__notice")?.textContent).toContain(
      `${name.en} (bottega)`,
    );
  });

  it("puts a stopped plugin above the others, with what stops and what to do", () => {
    show([official(SALES), official("com.weft.conversations", { state: "disabled" })], {
      failures: ["com.weft.conversations"],
    });
    expect(texts(".plugins__group > h3")).toEqual(["To fix", "Sell", "Add a plugin"]);
    const broken = item("Conversations");
    expect(broken.querySelector("h4")?.textContent).toBe("Conversations has stopped");
    expect(visible(broken)).toContain(en["settings.plugins.official.conversations.stops"]);
    expect(texts(".plugin-item__actions button", broken)).toEqual(["Check and turn on again"]);
    expect(broken.querySelector<HTMLButtonElement>(".button--primary")?.value).toBe("enable");
  });

  it("offers for a plugin of another release the removal that solves it, once", () => {
    const old = official(SALUTI, { version: "0.0.1", state: "disabled" });
    show([old], { documents: new Map([[SALUTI, 2]]) });
    const forms = document.querySelectorAll('[value="uninstall"]');
    expect(forms).toHaveLength(1);
    expect(forms[0]?.closest("details")).toBeNull();
    expect(forms[0]?.closest("form")?.querySelector("input[name=documents]")).toHaveProperty(
      "required",
      true,
    );
    expect(document.querySelector('[value="enable"]')).toBeNull();
  });

  it("does not say that a plugin which still runs has stopped", () => {
    show([other({ privatePackage: PACKAGE }, { about: ABOUT })], {
      screenless: ["com.example.board"],
    });
    const board = item("Workshop board");
    expect(board.querySelector("h4")?.textContent).toBe(
      "Workshop board does not work as it should",
    );
    expect(visible(board)).not.toContain(en["settings.plugins.fault.unknown"]);
    expect(board.querySelector(".plugin-item__actions a")?.getAttribute("href")).toBe(
      "#settings-plugins-add",
    );
  });

  it("puts back an official plugin with one button, and asks for the file of any other", () => {
    const retain_until = new Date("2026-08-01T10:00:00Z");
    const state = "uninstalled_retained" as const;
    show([
      official(SALUTI, { state, retain_until }),
      other({ state, retain_until }, { about: ABOUT }),
    ]);
    const button = item("Saluti").querySelector("button");
    expect(button?.textContent).toBe("Restore Saluti");
    expect(button?.value).toBe("official");
    expect(item("Workshop board").querySelector("button")).toBeNull();
    expect(visible(item("Workshop board"))).toContain(en["settings.plugins.restore.file"]);
    expect(texts(".plugins__head > p")).toEqual(["0 on, out of 2"]);
    expect(document.querySelector('[value="uninstall"]')).toBeNull();
  });

  it("keeps open only the details where the person just acted", () => {
    const pair = [official(SALUTI), official(SALES)];
    show(pair, { opened: SALES });
    expect(item("Sales").querySelector("details")).toHaveProperty("open", true);
    expect(item("Saluti").querySelector("details")).toHaveProperty("open", false);
  });

  it("offers only what can be installed now", () => {
    const offered = () =>
      [...document.querySelectorAll<HTMLInputElement>("#settings-plugins-add ~ ul input")].map(
        ({ value }) => value,
      );
    show([]);
    expect(texts(".plugins__head > p")[0]).toBe(en["settings.plugins.none"]);
    expect(offered()).toContain(SALUTI);
    expect(offered()).not.toContain(SALES);
    expect(offered()).not.toContain("com.weft.tax-it");
    const waiting = listedOfficialPlugins().filter(({ needs }) => needs?.length);
    expect(waiting.length).toBeGreaterThan(0);
    for (const { id } of waiting) expect(offered()).not.toContain(id);
    show([official("com.weft.conversations")]);
    expect(offered()).toContain("com.weft.email");
    expect(offered()).not.toContain("com.weft.conversations");
    show([official("com.weft.tax-it")]);
    expect(offered()).not.toContain(SALES);
    show([official("com.weft.conversations", { state: "disabled" })]);
    expect(offered()).not.toContain("com.weft.email");
  });

  it("works with thirty plugins, each one once, with names of its own on every control", () => {
    for (const locale of LOCALES) {
      const many = Array.from({ length: 30 }, (_, index) =>
        other(
          { plugin_id: `com.example.board-${index}` },
          { about: { ...ABOUT, work: PLUGIN_WORKS[index % PLUGIN_WORKS.length] ?? "other" } },
        ),
      );
      show(many, {}, locale);
      expect(document.querySelectorAll('[value="disable"]')).toHaveLength(30);
      expect(document.querySelectorAll(".plugins__group")).toHaveLength(PLUGIN_WORKS.length + 1);
      const ids = [...document.querySelectorAll("[id]")].map(({ id }) => id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const node of document.querySelectorAll("[aria-describedby], [aria-labelledby]"))
        for (const id of `${node.getAttribute("aria-describedby") ?? ""} ${node.getAttribute("aria-labelledby") ?? ""}`
          .split(" ")
          .filter(Boolean))
          expect(document.getElementById(id), id).not.toBeNull();
      expect(document.body.textContent).not.toMatch(/settings\.plugins\.|undefined|\{\w+\}/);
    }
  });
});
