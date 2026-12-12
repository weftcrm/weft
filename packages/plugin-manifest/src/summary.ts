// SPDX-License-Identifier: MIT

/**
 * The card in plain language, for the person who is about to install a plugin.
 * English and Italian. Unknown names stay as written, so a new record type is
 * still named. Known Sales names use the words the owner reads in the demo.
 */
import type { ManifestOp } from "./names.ts";

/** The parts of a checked manifest the summary reads. */
export interface SummarySource {
  readonly requiresCapabilities?: Readonly<Record<string, string>>;
  readonly providesCapabilities: Readonly<Record<string, string>>;
  readonly data: {
    readonly adds: { readonly recordTypes: readonly string[] };
    readonly grants: readonly SummaryGrant[];
    readonly export: boolean;
    readonly search: readonly string[];
  };
  readonly actions: readonly { readonly risk: string; readonly effects: readonly string[] }[];
  readonly events: {
    readonly emits: readonly {
      readonly id: string;
      readonly version?: number;
      readonly fields: readonly string[];
    }[];
    readonly subscribes: readonly {
      readonly id: string;
      readonly version?: number;
      readonly fields: readonly string[];
    }[];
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
  it: {
    name: "nome",
    phone: "telefono",
    phones: "numeri di telefono",
    email: "email",
    contact_id: "riferimento al contatto",
    lines: "righe",
    quote_id: "riferimento al preventivo",
  },
  en: {
    name: "name",
    phone: "phone",
    phones: "phone numbers",
    email: "email",
    contact_id: "contact reference",
    lines: "line items",
    quote_id: "quote reference",
  },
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
  if (resource === "sales.quote") return lang === "it" ? "dei preventivi" : "of quotes";
  return lang === "it" ? `di ${declared(resource)}` : `of ${declared(resource)}`;
}

function fieldLabels(fields: readonly string[], lang: SummaryLang): string[] {
  const labels: string[] = [];
  for (const field of fields)
    addLabel(
      labels,
      Object.hasOwn(FIELDS[lang], field) ? (FIELDS[lang][field] as string) : declared(field),
    );
  return labels;
}

function grantSentence(grant: SummaryGrant, lang: SummaryLang): string {
  if ("scope" in grant) return FILE_SENTENCE[lang][grant.op];
  const fields = joinList(fieldLabels(grant.fields, lang), lang);
  const target = partitive(lang, grant.resource);
  if (grant.op === "create" || grant.op === "delete") {
    const verb =
      grant.op === "create"
        ? lang === "it"
          ? "Crea"
          : "Creates"
        : lang === "it"
          ? "Cancella"
          : "Deletes";
    if (grant.resource === "sales.quote") {
      return lang === "it"
        ? `${verb} preventivi con accesso a ${fields}.`
        : `${verb} quotes with access to ${fields}.`;
    }
    return lang === "it"
      ? `${verb} record ${target} con accesso a ${fields}.`
      : `${verb} records ${target} with access to ${fields}.`;
  }
  return `${VERB[lang][grant.op]} ${fields} ${target}.`;
}

/** Declared action effects stay distinct from field grants. */
const SIDE_EFFECT: Record<string, Record<SummaryLang, string>> = {
  "records.write": {
    it: "Dichiara azioni che scrivono record.",
    en: "Declares actions that write records.",
  },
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
  event: { readonly id: string; readonly version?: number; readonly fields: readonly string[] },
  lang: SummaryLang,
): string {
  const fields = joinList(fieldLabels(event.fields, lang), lang);
  const ref = declared(`${event.id}@${event.version}`);
  const name =
    event.id === "sales.quote.drafted"
      ? lang === "it"
        ? `l'evento di bozza del preventivo (${ref})`
        : `the quote drafted event (${ref})`
      : ref;
  if (kind === "subscribe") {
    return lang === "it"
      ? `Quando arriva ${name} riceve ${fields}.`
      : `When ${name} arrives, receives ${fields}.`;
  }
  return lang === "it"
    ? `Quando emette ${name} invia ${fields}.`
    : `When it emits ${name}, sends ${fields}.`;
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
      : declared(connector.baseUrl);
  const call = lang === "it" ? `Chiama ${methods} su ${target}.` : `Calls ${methods} on ${target}.`;
  const routes = joinList(connector.paths.map(declared), lang);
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
        ? `nel fuso ${declared(job.timezone)}`
        : `in the ${declared(job.timezone)} time zone`;
  const when =
    lang === "it"
      ? `Esegue ${declared(job.id)} con orario ${declared(job.schedule)}, ${zone}.`
      : `Runs ${declared(job.id)} on schedule ${declared(job.schedule)}, ${zone}.`;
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
        : (ADDS[lang][type] ?? declared(type));
    addLabel(labels, label);
  }
  const list = joinList(labels, lang);
  return lang === "it" ? `Cerca ${list}.` : `Searches ${list}.`;
}

const checked = new WeakSet<SummarySource>();

function declared(value: string): string {
  return JSON.stringify(value).replace(
    /[<>&]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// Only the validator registers its frozen copy for rendering.
export function renderCheckedSummary(manifest: SummarySource): Record<SummaryLang, string> {
  checked.add(manifest);
  return { en: summarize(manifest, "en"), it: summarize(manifest, "it") };
}

/** One paragraph. Each fact is its own sentence. */
export function summarize(manifest: SummarySource, lang: SummaryLang): string {
  if (!checked.has(manifest))
    throw new TypeError("Use checkManifest before summarizing a manifest.");
  const sentences: string[] = [];
  const adds: string[] = [];
  for (const recordType of manifest.data.adds.recordTypes) {
    addLabel(adds, ADDS[lang][recordType] ?? declared(recordType));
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
    sentences.push(
      lang === "it"
        ? "Dichiara un'azione a rischio di invio di messaggi ai clienti."
        : "Declares an action with customer messaging risk.",
    );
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
  const requires = Object.entries(manifest.requiresCapabilities ?? {});
  const provides = Object.entries(manifest.providesCapabilities);
  const capabilities = (entries: [string, string][]) =>
    joinList(
      entries.map(([name, version]) => `${declared(name)} (${declared(version)})`),
      lang,
    );
  const changes = manifest.data.grants.some((grant) => grant.op !== "read");
  if (!changes) {
    sentences.push(
      lang === "it" ? "Nessun permesso di scrittura richiesto." : "Requests no write grants.",
    );
  }
  if (manifest.events.emits.length + manifest.events.subscribes.length === 0) {
    sentences.push(lang === "it" ? "Non invia né riceve eventi." : "Sends and receives no events.");
  }
  if (requires.length > 0) {
    sentences.push(
      lang === "it"
        ? `Richiede le funzionalità ${capabilities(requires)}.`
        : `Requires the capabilities ${capabilities(requires)}.`,
    );
  }
  if (provides.length > 0) {
    sentences.push(
      lang === "it"
        ? `Offre le funzionalità ${capabilities(provides)}.`
        : `Provides the capabilities ${capabilities(provides)}.`,
    );
  }
  const header =
    lang === "it" ? "Il plugin dichiara quanto segue." : "The plugin declares the following.";
  return [header, ...sentences].join(" ");
}
