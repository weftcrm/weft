// SPDX-License-Identifier: MIT

/**
 * The card in plain language, for the person who is about to install a plugin.
 * English and Italian. Unknown names stay as written, so a new record type is
 * still named. Known Sales names use the words the owner reads in the demo.
 */
import type { ManifestOp } from "./names.ts";

/** The parts of a checked manifest the summary reads. */
export interface SummarySource {
  readonly providesCapabilities: Readonly<Record<string, string>>;
  readonly data: {
    readonly adds: { readonly recordTypes: readonly string[] };
    readonly grants: readonly SummaryGrant[];
    readonly export: boolean;
    readonly search: readonly string[];
  };
  readonly actions: readonly { readonly risk: string; readonly effects: readonly string[] }[];
  readonly events: {
    readonly emits: readonly { readonly id: string; readonly fields: readonly string[] }[];
    readonly subscribes: readonly { readonly id: string; readonly fields: readonly string[] }[];
  };
  readonly connectors: readonly {
    readonly methods: readonly string[];
    readonly baseUrl: string;
    readonly paths: readonly string[];
  }[];
  readonly jobs: readonly {
    readonly id: string;
    readonly schedule: string;
    readonly timezone: string;
  }[];
  readonly migrations?: { readonly kind: "declarative" };
}

type SummaryGrant =
  | { readonly resource: string; readonly op: ManifestOp; readonly fields: readonly string[] }
  | { readonly op: ManifestOp; readonly scope: "own_plugin" };

export const SUMMARY_LANGS = ["it", "en"] as const;
export type SummaryLang = (typeof SUMMARY_LANGS)[number];

const ADDS: Record<SummaryLang, Record<string, string>> = {
  it: {
    "sales.quote": "preventivi",
    "sales.quotes": "preventivi",
    "sales.order": "ordini",
    "sales.orders": "ordini",
    "sales.product": "prodotti",
    "sales.products": "prodotti",
    "sales.deal": "trattative",
    "sales.deals": "trattative",
  },
  en: {
    "sales.quote": "quotes",
    "sales.quotes": "quotes",
    "sales.order": "orders",
    "sales.orders": "orders",
    "sales.product": "products",
    "sales.products": "products",
    "sales.deal": "deals",
    "sales.deals": "deals",
  },
};

const FIELDS: Record<SummaryLang, Record<string, string>> = {
  it: { name: "nome", phone: "telefono", phones: "telefono", email: "email" },
  en: { name: "name", phone: "phone", phones: "phone", email: "email" },
};

const VERB: Record<SummaryLang, Record<ManifestOp, string>> = {
  it: { read: "Legge", create: "Crea", update: "Scrive", delete: "Cancella" },
  en: { read: "Reads the", create: "Creates the", update: "Writes the", delete: "Deletes the" },
};

const FILE_SENTENCE: Record<SummaryLang, Record<ManifestOp, string>> = {
  it: {
    read: "Legge i file del plugin.",
    create: "Crea file del plugin.",
    update: "Aggiorna i file del plugin.",
    delete: "Cancella i file del plugin.",
  },
  en: {
    read: "Reads the plugin's files.",
    create: "Creates the plugin's files.",
    update: "Updates the plugin's files.",
    delete: "Deletes the plugin's files.",
  },
};

function joinList(items: readonly string[], lang: SummaryLang): string {
  if (items.length <= 1) return items[0] ?? "";
  const head = items.slice(0, -1);
  const last = items[items.length - 1] ?? "";
  const conj = lang === "it" ? "e" : "and";
  if (head.length === 1) return `${head[0]} ${conj} ${last}`;
  return `${head.join(", ")} ${conj} ${last}`;
}

function addLabel(labels: string[], label: string): void {
  if (!labels.includes(label)) labels.push(label);
}

function partitive(lang: SummaryLang, resource: string): string {
  if (resource === "core.contact") return lang === "it" ? "dei contatti" : "of contacts";
  return lang === "it" ? `di ${resource}` : `of ${resource}`;
}

function fieldLabels(fields: readonly string[], lang: SummaryLang): string[] {
  const labels: string[] = [];
  for (const field of fields) addLabel(labels, FIELDS[lang][field] ?? field);
  return labels;
}

function grantSentence(grant: SummaryGrant, lang: SummaryLang): string {
  if ("scope" in grant) return FILE_SENTENCE[lang][grant.op];
  const verb = VERB[lang][grant.op];
  return `${verb} ${joinList(fieldLabels(grant.fields, lang), lang)} ${partitive(lang, grant.resource)}.`;
}

/** Side effects a person must see. Ordinary record read and write stay with the grants. */
const SIDE_EFFECT: Record<string, Record<SummaryLang, string>> = {
  "records.delete": { it: "Può cancellare record.", en: "Can delete records." },
  "messaging.send": {
    it: "Può mandare messaggi ai clienti.",
    en: "Can send messages to customers.",
  },
  "sales.price.set": { it: "Può cambiare i prezzi.", en: "Can change prices." },
  "payments.charge": { it: "Può addebitare un pagamento.", en: "Can charge a payment." },
  "payments.refund": { it: "Può rimborsare un pagamento.", en: "Can refund a payment." },
  "external.unknown": {
    it: "Può chiamare un servizio esterno.",
    en: "Can call an external service.",
  },
};

function eventSentence(
  kind: "emit" | "subscribe",
  event: { readonly id: string; readonly fields: readonly string[] },
  lang: SummaryLang,
): string {
  const fields = joinList(fieldLabels(event.fields, lang), lang);
  if (kind === "subscribe") {
    return lang === "it"
      ? `Quando arriva ${event.id} riceve ${fields}.`
      : `When ${event.id} arrives, receives ${fields}.`;
  }
  return lang === "it"
    ? `Quando emette ${event.id} invia ${fields}.`
    : `When it emits ${event.id}, sends ${fields}.`;
}

function connectorSentences(
  connector: {
    readonly methods: readonly string[];
    readonly baseUrl: string;
    readonly paths: readonly string[];
  },
  lang: SummaryLang,
): string[] {
  const methods = joinList([...connector.methods], lang);
  const target =
    connector.baseUrl === "configured-at-install"
      ? lang === "it"
        ? "un indirizzo scelto all'installazione"
        : "an address chosen at installation"
      : connector.baseUrl;
  const call = lang === "it" ? `Chiama ${methods} su ${target}.` : `Calls ${methods} on ${target}.`;
  const routes = joinList([...connector.paths], lang);
  const reach = lang === "it" ? `Può raggiungere ${routes}.` : `May reach ${routes}.`;
  const secret =
    lang === "it" ? "Usa una credenziale tenuta dal core." : "Uses a credential held by the core.";
  return [call, reach, secret];
}

function jobSentences(
  job: { readonly id: string; readonly schedule: string; readonly timezone: string },
  lang: SummaryLang,
): string[] {
  const zone =
    job.timezone === "site"
      ? lang === "it"
        ? "nel fuso del sito"
        : "in the site's time zone"
      : lang === "it"
        ? `nel fuso ${job.timezone}`
        : `in the ${job.timezone} time zone`;
  const when =
    lang === "it"
      ? `Esegue ${job.id} con orario ${job.schedule}, ${zone}.`
      : `Runs ${job.id} on schedule ${job.schedule}, ${zone}.`;
  const missed = lang === "it" ? "Se manca l'orario, salta." : "A missed run is skipped.";
  return [when, missed];
}

function searchSentence(types: readonly string[], lang: SummaryLang): string | undefined {
  if (types.length === 0) return undefined;
  const labels: string[] = [];
  for (const type of types) {
    const label =
      type === "core.contact"
        ? lang === "it"
          ? "i contatti"
          : "contacts"
        : (ADDS[lang][type] ?? type);
    addLabel(labels, label);
  }
  const list = joinList(labels, lang);
  return lang === "it" ? `Cerca ${list}.` : `Searches ${list}.`;
}

/** One paragraph. Each fact is its own sentence. */
export function summarize(manifest: SummarySource, lang: SummaryLang): string {
  const sentences: string[] = [];
  const adds: string[] = [];
  for (const recordType of manifest.data.adds.recordTypes) {
    addLabel(adds, ADDS[lang][recordType] ?? recordType);
  }
  for (const capability of Object.keys(manifest.providesCapabilities)) {
    const label = ADDS[lang][capability];
    if (label !== undefined) addLabel(adds, label);
  }
  if (adds.length > 0) {
    const list = joinList(adds, lang);
    sentences.push(lang === "it" ? `Aggiunge ${list}.` : `Adds ${list}.`);
  }
  for (const grant of manifest.data.grants) sentences.push(grantSentence(grant, lang));
  if (manifest.data.export) {
    sentences.push(lang === "it" ? "Esporta dati." : "Exports data.");
  }
  const search = searchSentence(manifest.data.search, lang);
  if (search !== undefined) sentences.push(search);
  for (const event of manifest.events.subscribes) {
    sentences.push(eventSentence("subscribe", event, lang));
  }
  for (const event of manifest.events.emits) {
    sentences.push(eventSentence("emit", event, lang));
  }
  const seen = new Set<string>();
  for (const action of manifest.actions) {
    for (const effect of action.effects) {
      const text = SIDE_EFFECT[effect]?.[lang];
      if (text === undefined || seen.has(effect)) continue;
      seen.add(effect);
      sentences.push(text);
    }
  }
  if (
    !seen.has("messaging.send") &&
    manifest.actions.some((action) => action.risk === "customer_message")
  ) {
    const text = SIDE_EFFECT["messaging.send"]?.[lang];
    if (text !== undefined) sentences.push(text);
  }
  for (const connector of manifest.connectors) {
    sentences.push(...connectorSentences(connector, lang));
  }
  for (const job of manifest.jobs) sentences.push(...jobSentences(job, lang));
  if (manifest.migrations !== undefined) {
    sentences.push(
      lang === "it" ? "Applica migrazioni dichiarative." : "Applies declarative migrations.",
    );
  }
  if (sentences.length === 0) {
    return lang === "it"
      ? "Non aggiunge dati e non legge campi."
      : "Adds no data and reads no fields.";
  }
  return sentences.join(" ");
}
