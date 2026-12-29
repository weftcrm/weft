// SPDX-License-Identifier: AGPL-3.0-only
import {
  listedOfficialPlugins,
  type OfficialPluginEntry,
  type PluginInstallation,
  pluginNeedsReleaseRestore,
  releaseCard,
} from "@weft/core";
import { type BarrierCode, managedBarrierConfigured } from "@weft/core/plugin-barrier";
import {
  type ManifestTouches,
  type PluginManifest,
  type PluginWork,
  TOUCHED_LABELS,
} from "@weft/plugin-manifest";
import type { Locale } from "../../i18n/locale";
import type { MessageKey, Translate } from "../../i18n/translate";

export function barrierMessageKey(code: Exclude<BarrierCode, "barrier_ready">): MessageKey {
  if (
    managedBarrierConfigured() &&
    (code === "barrier_report_missing" ||
      code === "barrier_report_tampered" ||
      code === "barrier_report_mismatch" ||
      code === "barrier_report_stale" ||
      code === "barrier_report_failed")
  )
    return `settings.plugins.managed.${code}`;
  return `settings.plugins.${code}`;
}

/** The entry of this release, for a plugin that came with Weft and not in a package of its own. */
export function officialEntry(
  plugin: Pick<PluginInstallation, "plugin_id" | "publisher" | "privatePackage">,
): OfficialPluginEntry | undefined {
  if (plugin.privatePackage) return undefined;
  return listedOfficialPlugins().find(
    ({ id, publisher }) => id === plugin.plugin_id && publisher === plugin.publisher,
  );
}

export function officialText(t: Translate, folder: string, part: "name" | "does" | "stops") {
  // Every official folder has the three texts: a unit test checks them.
  return t(`settings.plugins.official.${folder}.${part}` as MessageKey);
}

export interface PluginWords {
  readonly official?: OfficialPluginEntry;
  readonly publisher: string;
  readonly work: PluginWork;
  /** The technical name, when the author gave no other. */
  readonly name: string;
  readonly does?: string;
}

export function pluginWords(plugin: PluginInstallation, locale: Locale, t: Translate): PluginWords {
  const official = officialEntry(plugin);
  if (official)
    return {
      official,
      publisher: plugin.publisher,
      work: official.work ?? "other",
      name: officialText(t, official.folder, "name"),
      does: officialText(t, official.folder, "does"),
    };
  const about = plugin.card?.about;
  return {
    publisher: plugin.publisher,
    work: about?.work ?? "other",
    name: about?.name[locale] ?? plugin.plugin_id,
    ...(about && { does: about.description[locale] }),
  };
}

export type PluginFault = "files" | "package" | "release" | "card" | "screens";

/** Why a plugin does not work, the first being the one to solve first. */
export function pluginFaults(
  plugin: PluginInstallation,
  failures: readonly string[],
  screenless: readonly string[],
): PluginFault[] {
  if (plugin.state === "uninstalled_retained") return [];
  const faults: PluginFault[] = [];
  // Turning on a plugin of another release is always refused, so this comes before its files.
  if (pluginNeedsReleaseRestore(plugin)) faults.push("release");
  if (plugin.manifestIssue) faults.push("card");
  if (failures.includes(plugin.plugin_id)) faults.push(plugin.privatePackage ? "package" : "files");
  if (screenless.includes(plugin.plugin_id)) faults.push("screens");
  return faults;
}

const KNOWN = {
  "core.contact": "contacts",
  "core.file": "files",
  "sales.quote": "quotes",
  "sales.order": "orders",
  "sales.product": "products",
  "sales.deal": "deals",
} as const;
type Data =
  (typeof KNOWN)[keyof typeof KNOWN] | "prices" | "consents" | "documents" | "own" | "others";

/** The lists of `data.touches`, in short sentences. */
function touchedSentences(touches: ManifestTouches, locale: Locale, t: Translate): string[] {
  const list = (items: readonly string[]) => new Intl.ListFormat(locale).format(items);
  const { outside } = touches;
  const places = outside.map((at) =>
    at === "chosen" ? t("settings.plugins.data.at.chosen") : new URL(at).host,
  );
  return [
    ...(["reads", "writes"] as const).flatMap((op) =>
      touches[op].length
        ? t(`settings.plugins.data.${op}`, {
            list: list(touches[op].map((data) => TOUCHED_LABELS[data][locale])),
          })
        : [],
    ),
    ...(places.length ? [t("settings.plugins.data.outside", { list: list(places) })] : []),
  ];
}

/**
 * What a card declares, in short sentences. It says only what the card says. Data it has no word
 * for is "other data", and a card that asks for something else never reads as one that asks for
 * nothing.
 *
 * The lists of an official plugin come from the release, whose code runs, and only for an
 * installed card of that same release. Those of another author are only their statement, so they
 * come after the rights, which Weft enforces.
 */
export function dataSentences(
  card: PluginManifest | undefined,
  official: OfficialPluginEntry | undefined,
  locale: Locale,
  t: Translate,
): string[] {
  if (!card) return [t("settings.plugins.data.unknown")];
  // The core refuses an official tax pack with code, so without actions it is only its content.
  if (official && Object.hasOwn(card.providesCapabilities, "tax.regime") && !card.actions.length)
    return [t("settings.plugins.data.tax")];
  const { data, actions, events, connectors } = card;
  const current = official && releaseCard(card) === official.card;
  const touches = current ? official.touches : undefined;
  const own = [...data.adds.recordTypes, ...(data.adds.companyRecordTypes ?? [])];
  const reads = new Set<Data>();
  const writes = new Set<Data>();
  const outside = new Set<string>();
  const word = (resource: string): Data => {
    if (own.includes(resource)) return "own";
    // An event or an action starts with its record type: "core.contact.created".
    const type = resource.split(".").slice(0, 2).join(".").replace(/s$/, "");
    return Object.hasOwn(KNOWN, type) ? KNOWN[type as keyof typeof KNOWN] : "others";
  };
  for (const grant of data.grants) {
    const resource = "resource" in grant ? grant.resource : "core.file";
    (grant.op === "read" ? reads : writes).add(word(resource));
  }
  for (const type of data.search) reads.add(word(type));
  for (const { id } of events.subscribes) reads.add(word(id));
  const effects = new Set(actions.flatMap((action) => action.effects as readonly string[]));
  for (const { record, mcp, interactive, calls, effects: does } of actions) {
    if (record) (record.op === "read" ? reads : writes).add(word(record.resource));
    for (const { resource } of mcp?.read ?? []) reads.add(word(resource));
    if (interactive?.names) reads.add("contacts");
    for (const type of [...(interactive?.reads ?? []), ...(interactive?.linked ?? [])])
      reads.add(word(type));
    if (interactive?.linked && does.includes("records.write"))
      for (const type of interactive.linked) writes.add(word(type));
    for (const call of calls) {
      const [action = ""] = call.split("@");
      (/\.(?:read|list|get|search)$/.test(action) ? reads : writes).add(word(action));
    }
  }
  if (effects.has("records.read") && !reads.size) reads.add("others");
  if ((effects.has("records.write") || effects.has("records.delete")) && !writes.size)
    writes.add("others");
  if (effects.has("sales.price.set")) writes.add("prices");
  if (data.consentEvidence) reads.add("consents");
  if (Object.keys(data.consentRequests ?? {}).length) writes.add("consents");
  if (card.personalDocuments?.length) writes.add("documents");
  for (const { baseUrl } of connectors)
    outside.add(
      baseUrl === "configured-at-install"
        ? t("settings.plugins.data.at.chosen")
        : new URL(baseUrl).host,
    );
  for (const provider of Object.keys(data.consentEvidence?.ai?.providers ?? {}))
    outside.add(provider);
  if (effects.has("external.unknown") && !outside.size)
    outside.add(t("settings.plugins.data.at.service"));

  const list = (items: Iterable<string>) => new Intl.ListFormat(locale).format(items);
  const named = (items: ReadonlySet<Data>) =>
    list([...items].map((item) => t(`settings.plugins.data.of.${item}`)));
  const sentences: string[] = [];
  if (touches) sentences.push(...touchedSentences(touches, locale, t));
  else {
    if (reads.size) sentences.push(t("settings.plugins.data.reads", { list: named(reads) }));
    if (writes.size) sentences.push(t("settings.plugins.data.writes", { list: named(writes) }));
    // The code of an official plugin runs in Weft, whatever a card of another release lists.
    if (official && !current)
      sentences.push(
        t(`settings.plugins.data.${reads.size || writes.size ? "partial" : "unlisted"}`),
      );
  }
  if (effects.has("messaging.send")) sentences.push(t("settings.plugins.data.messages"));
  if (effects.has("payments.charge") || effects.has("payments.refund"))
    sentences.push(t("settings.plugins.data.money"));
  if (data.export) sentences.push(t("settings.plugins.data.export"));
  if (outside.size && !touches)
    sentences.push(t("settings.plugins.data.outside", { list: list(outside) }));
  const stated = !official && data.touches ? touchedSentences(data.touches, locale, t) : [];
  const statement = stated.length
    ? [t("settings.plugins.data.stated", { list: stated.join(" ") })]
    : [];
  if (sentences.length) return [...sentences, ...statement];
  const more =
    actions.length +
    events.emits.length +
    card.jobs.length +
    own.length +
    data.adds.lineKinds.length +
    (card.screens?.length ?? 0) +
    (card.imports?.length ?? 0);
  return [
    t(more ? "settings.plugins.data.details" : "settings.plugins.data.nothing"),
    ...statement,
  ];
}
