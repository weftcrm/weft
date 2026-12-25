// SPDX-License-Identifier: MIT

/**
 * The card in plain language, for the person who is about to install a plugin.
 * English and Italian. Unknown names stay as written, so a new record type is
 * still named. Known Sales names use the words the owner reads in the demo.
 */
import type { ManifestOp, Risk } from "./names.ts";
import { sceneFields } from "./screens.ts";
import { type ManifestTouches, TOUCHED_LABELS, type TouchedData } from "./touches.ts";
import type { PluginManifest } from "./validate.ts";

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
    readonly responses?: readonly {
      action: string;
      kind: string;
      purpose: string;
      maxBytes: number;
    }[];
    readonly inbound?: readonly string[];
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
  | { readonly op: Exclude<ManifestOp, "link">; readonly scope: "own_plugin" };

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
    "tax.regime": "regimi fiscali",
    "conversations.channel": "canali di conversazione",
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
    "tax.regime": "tax regimes",
    "conversations.channel": "conversation channels",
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

const VERB: Record<SummaryLang, Record<Exclude<ManifestOp, "link">, string>> = {
  it: { read: "Legge", create: "Crea", update: "Scrive", delete: "Cancella" },
  en: { read: "Reads the", create: "Creates the", update: "Writes the", delete: "Deletes the" },
};

const FILE_SENTENCE: Record<SummaryLang, Record<Exclude<ManifestOp, "link">, string>> = {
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

const IT_ARTICLES: Record<string, string> = {
  contact_id: "il riferimento al contatto",
  quote_id: "il riferimento al preventivo",
  lines: "le righe",
};

function fieldLabels(fields: readonly string[], lang: SummaryLang, articles = false): string[] {
  const labels: string[] = [];
  for (const field of fields)
    addLabel(
      labels,
      lang === "it" && articles && Object.hasOwn(IT_ARTICLES, field)
        ? (IT_ARTICLES[field] as string)
        : Object.hasOwn(FIELDS[lang], field)
          ? (FIELDS[lang][field] as string)
          : declared(field),
    );
  return labels;
}

function grantSentence(grant: SummaryGrant, lang: SummaryLang): string {
  if ("scope" in grant) return FILE_SENTENCE[lang][grant.op];
  if (grant.op === "link")
    return lang === "it"
      ? `Collega e scollega i contatti dai record di ${declared(grant.resource)}.`
      : `Links and unlinks contacts for ${declared(grant.resource)} records.`;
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
        ? `${verb} preventivi con ${joinList(fieldLabels(grant.fields, lang, true), lang)}.`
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
  "records.read": { it: "Può leggere record.", en: "Can read records." },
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
  const fields = joinList(fieldLabels(event.fields, lang, true), lang);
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
    readonly responses?: readonly {
      action: string;
      kind: string;
      purpose: string;
      maxBytes: number;
    }[];
    readonly inbound?: readonly string[];
    readonly methods: readonly string[];
    readonly baseUrl: string;
    readonly paths: readonly string[];
  },
  lang: SummaryLang,
): string[] {
  const methods = joinList([...connector.methods], lang);
  const configured = connector.baseUrl === "configured-at-install";
  const target = configured
    ? lang === "it"
      ? "un indirizzo scelto all'installazione"
      : "an address chosen at installation"
    : declared(connector.baseUrl);
  const call = lang === "it" ? `Chiama ${methods} su ${target}.` : `Calls ${methods} on ${target}.`;
  const routes = joinList(connector.paths.map(declared), lang);
  const reach = lang === "it" ? `Può raggiungere ${routes}.` : `May reach ${routes}.`;
  const secret =
    lang === "it" ? "Usa una credenziale tenuta dal core." : "Uses a credential held by the core.";
  const hooks = connector.inbound
    ? [
        (lang === "it"
          ? "Webhook attivabili dal titolare per "
          : "The owner can enable webhooks for ") +
          joinList(connector.inbound.map(declared), lang) +
          ".",
      ]
    : [];
  const replies =
    connector.responses?.map((r) =>
      lang === "it"
        ? `Risposta ${declared(r.action)} per ${declared(r.purpose)} fino a ${r.maxBytes} byte (${r.kind === "asset" ? "file riservato" : "JSON al plugin"}).`
        : `Response ${declared(r.action)} for ${declared(r.purpose)} up to ${r.maxBytes} bytes (${r.kind === "asset" ? "private file" : "JSON to plugin"}).`,
    ) ?? [];
  if (configured) return [call, reach, secret, ...hooks, ...replies];
  const host =
    lang === "it"
      ? "Il manifesto dichiara il nome host. Una connessione richiede una verifica separata degli indirizzi di rete."
      : "The manifest declares the host name. A connection requires a separate network address check.";
  return [call, host, reach, secret, ...hooks];
}

const RISK_LABELS: Record<Risk, Record<SummaryLang, string>> = {
  read: { en: "reading", it: "lettura" },
  internal_write: { en: "changing internal data", it: "modifica dei dati interni" },
  customer_message: { en: "customer messages", it: "invio di messaggi ai clienti" },
  delete: { en: "deletion", it: "cancellazione" },
  pricing: { en: "price changes", it: "modifica dei prezzi" },
  money: {
    en: "money or high-risk external effects",
    it: "denaro o effetti esterni ad alto rischio",
  },
};

function scheduleLabel(schedule: string, lang: SummaryLang): string {
  const [minute = "*", hour = "*", day = "*", month = "*", weekday = "*"] = schedule.split(" ");
  const it = lang === "it";
  const pad = (part: string) => part.padStart(2, "0");
  const parts: string[] = [];
  if (hour !== "*" && minute !== "*") {
    parts.push(it ? `alle ${pad(hour)}:${pad(minute)}` : `at ${pad(hour)}:${pad(minute)}`);
  } else if (hour !== "*") {
    const start = `${pad(hour)}:00`;
    const end = `${pad(hour)}:59`;
    parts.push(
      it ? `ogni minuto dalle ${start} alle ${end}` : `every minute from ${start} to ${end}`,
    );
  } else {
    parts.push(
      minute === "*"
        ? it
          ? "ogni minuto"
          : "every minute"
        : it
          ? `al minuto ${Number(minute)} di ogni ora`
          : `at minute ${Number(minute)} of every hour`,
    );
  }
  if (weekday !== "*") {
    const name = new Intl.DateTimeFormat(lang, { weekday: "long", timeZone: "UTC" }).format(
      Date.UTC(2024, 0, 7 + Number(weekday)),
    );
    parts.push(it ? `ogni ${name}` : `every ${name}`);
  } else if (day !== "*") {
    parts.push(it ? `il giorno ${Number(day)} del mese` : `on day ${Number(day)} of the month`);
  } else {
    parts.push(it ? "ogni giorno" : "every day");
  }
  if (month !== "*") {
    const name = new Intl.DateTimeFormat(lang, { month: "long", timeZone: "UTC" }).format(
      Date.UTC(2024, Number(month) - 1, 1),
    );
    parts.push(it ? `a ${name}` : `in ${name}`);
  }
  if (Number(day) >= 29 && (month === "*" || Number(month) === 2)) {
    parts.push(it ? "quando quella data esiste" : "when that date exists");
  }
  return parts.join(" ");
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
      ? `Esegue ${declared(job.id)} ${scheduleLabel(job.schedule, lang)}, ${zone}.`
      : `Runs ${declared(job.id)} ${scheduleLabel(job.schedule, lang)}, ${zone}.`;
  const missed =
    lang === "it" ? "Un'esecuzione saltata non viene recuperata." : "A missed run is skipped.";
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
export function renderCheckedSummary(manifest: PluginManifest): Record<SummaryLang, string> {
  checked.add(manifest);
  return { en: summarize(manifest, "en"), it: summarize(manifest, "it") };
}

/** One paragraph. Each fact is its own sentence. */
/** What the publisher states. The rights are in the other sentences. */
function touchesSentence({ reads, writes, outside }: ManifestTouches, lang: SummaryLang): string {
  const said = (items: readonly TouchedData[]) =>
    joinList(
      items.map((item) => TOUCHED_LABELS[item][lang]),
      lang,
    );
  const chosen = lang === "it" ? "un indirizzo scelto dall'azienda" : "an address the company sets";
  const places = joinList(
    outside.map((place) => (place === "chosen" ? chosen : declared(place))),
    lang,
  );
  const parts =
    lang === "it"
      ? [
          `legge ${said(reads) || "nessun dato"}`,
          `scrive ${said(writes) || "nessun dato"}`,
          `scambia dati con ${places || "nessun indirizzo esterno"}`,
        ]
      : [
          `reads ${said(reads) || "no data"}`,
          `writes ${said(writes) || "no data"}`,
          `exchanges data with ${places || "no outside address"}`,
        ];
  return lang === "it"
    ? `Chi lo pubblica dichiara che ${parts.join("; ")}. Questa dichiarazione non dà permessi.`
    : `Its publisher states that it ${parts.join("; ")}. This statement gives no permission.`;
}

export function summarize(
  source: SummarySource,
  lang: SummaryLang,
  previous?: SummarySource,
): string {
  const sentences = declarations(source, lang);
  if (previous) {
    const existing = new Set(declarations(previous, lang));
    return sentences.filter((line) => !existing.has(line)).join(" ");
  }
  const manifest = source as PluginManifest;
  const identity = `${declared(manifest.id)} (${declared(manifest.version)})`;
  const publisher = declared(manifest.publisher);
  const header =
    lang === "it"
      ? `Il plugin ${identity} dichiara come editore ${publisher}. Il manifesto dichiara quanto segue.`
      : `Plugin ${identity} lists ${publisher} as its publisher. The manifest declares the following.`;
  return [header, ...sentences].join(" ");
}

function declarations(source: SummarySource, lang: SummaryLang): string[] {
  if (!checked.has(source)) throw new TypeError("Use checkManifest before summarizing a manifest.");
  const manifest = source as PluginManifest;
  const sentences: string[] = [];
  if (manifest.about) {
    const name = declared(manifest.about.name[lang]);
    const description = declared(manifest.about.description[lang].replace(/\.$/, ""));
    sentences.push(
      lang === "it"
        ? `L'autore lo chiama ${name} e lo descrive così: ${description}.`
        : `Its author calls it ${name} and describes it so: ${description}.`,
    );
  }
  const adds: string[] = [];
  for (const recordType of [
    ...manifest.data.adds.recordTypes,
    ...(manifest.data.adds.companyRecordTypes ?? []),
  ]) {
    addLabel(adds, ADDS[lang][recordType] ?? declared(recordType));
  }
  if (adds.length > 0) {
    const list = joinList(adds, lang);
    sentences.push(lang === "it" ? `Aggiunge ${list}.` : `Adds ${list}.`);
  }
  for (const [type, { access }] of Object.entries(manifest.data.companySchemas ?? {})) {
    if (access !== "plugin.reserved") continue;
    const name = ADDS[lang][type] ?? declared(type);
    sentences.push(
      lang === "it"
        ? `Solo il titolare e chi ha il permesso ${declared(access)} leggono ${name}.`
        : `Only the owner and people with the permission ${declared(access)} read ${name}.`,
    );
  }
  for (const [purpose, request] of Object.entries(manifest.data.consentRequests ?? {})) {
    sentences.push(
      lang === "it"
        ? `Chiede il consenso per ${declared(purpose)}.`
        : `Requests consent for ${declared(purpose)}.`,
    );
    if (request.internalDeclaration)
      sentences.push(
        lang === "it"
          ? "Mostra internamente le dichiarazioni senza prova del titolare."
          : "Displays owner declarations without evidence internally.",
      );
  }
  if (manifest.data.consentEvidence) {
    const ai = manifest.data.consentEvidence.ai;
    if (ai) {
      const names = joinList(Object.keys(ai.providers).map(declared), lang);
      sentences.push(
        lang === "it"
          ? `Dichiara dati sanitari strutturati per ${names} con due consensi separati.`
          : `Declares structured health data for ${names} with two separate consents.`,
      );
    }
    const purposes = joinList(manifest.data.consentEvidence.purposes.map(declared), lang);
    const health = manifest.data.consentEvidence.healthPurposes;
    if (health?.length) {
      const names = joinList(health.map(declared), lang);
      sentences.push(
        lang === "it"
          ? `La revoca cancella i dati sanitari per ${names}.`
          : `Withdrawal erases health data for ${names}.`,
      );
    }
    sentences.push(
      lang === "it"
        ? `Associa prove di consenso ai file riservati per ${purposes}.`
        : `Binds consent evidence to private files for ${purposes}.`,
    );
  }
  for (const grant of manifest.data.grants) sentences.push(grantSentence(grant, lang));
  for (const record of manifest.data.personExport?.records ?? []) {
    const title = declared(record.title[lang]);
    const quoted = (items: readonly { readonly name?: { en: string; it: string } }[]) =>
      joinList(
        items.flatMap(({ name }) => (name ? [declared(name[lang])] : [])),
        lang,
      );
    const withheld = record.withheld ?? [];
    const company = withheld.filter(({ as }) => as === "company");
    const hidden = withheld.filter(({ as }) => as !== "company").map(({ path }) => declared(path));
    if (record.fields.length > 0)
      sentences.push(
        lang === "it"
          ? `Nella copia dei dati di una persona, ${title} mostra ${quoted(record.fields)}.`
          : `In the export of a person's data, ${title} shows ${quoted(record.fields)}.`,
      );
    if (company.length > 0)
      sentences.push(
        lang === "it"
          ? `La copia di ${title} dice alla persona che non contiene ${quoted(company)}, e perché.`
          : `The export of ${title} tells the person that it leaves out ${quoted(company)}, and why.`,
      );
    if (hidden.length > 0)
      sentences.push(
        lang === "it"
          ? `La copia di ${title} esclude come codici tecnici, dati del personale o di altre persone ${joinList(hidden, lang)}.`
          : `The export of ${title} leaves out as technical codes, staff data or data of other people ${joinList(hidden, lang)}.`,
      );
  }
  if (manifest.data.personExportFile)
    sentences.push(
      lang === "it"
        ? "Come si legge nella copia dei dati di una persona è scritto in un file firmato del pacchetto."
        : "A signed file of the package says how it reads in the export of a person's data.",
    );
  if (manifest.data.touches) sentences.push(touchesSentence(manifest.data.touches, lang));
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
  const coreCalls = new Set<string>();
  const otherCalls = new Set<string>();
  for (const action of manifest.actions) {
    const reference = declared(`${action.id}@${action.version}`);
    const risk = RISK_LABELS[action.risk][lang];
    sentences.push(
      lang === "it"
        ? `Azione ${reference}. Rischio dichiarato: ${risk}.`
        : `Action ${reference}. Declared risk: ${risk}.`,
    );
    if (action.record?.mcp)
      sentences.push(
        lang === "it"
          ? `Scrittura MCP facoltativa: ${reference}.`
          : `Optional MCP write: ${reference}.`,
      );
    if (action.mcp) {
      sentences.push(
        lang === "it"
          ? `Offre agli assistenti lo strumento di sola lettura ${reference}.`
          : `Offers assistants the read-only tool ${reference}.`,
      );
      for (const entry of action.mcp.read) {
        const fields = joinList(fieldLabels(entry.fields, lang), lang);
        sentences.push(
          lang === "it"
            ? `Lo strumento legge ${fields} ${partitive(lang, entry.resource)} tra i record visibili alla persona.`
            : `The tool reads ${fields} ${partitive(lang, entry.resource)} from records visible to the person.`,
        );
      }
    }
    if (action.interactive) {
      const { purpose, names, reads, linked } = action.interactive;
      sentences.push(
        lang === "it"
          ? `Risponde a una persona che attende, dalla scheda di un contatto, con ${reference}.`
          : `Answers a person who waits, from one contact, with ${reference}.`,
      );
      if (purpose)
        sentences.push(
          lang === "it"
            ? `Funziona solo con il consenso attivo per ${declared(purpose)}.`
            : `Works only with live consent for ${declared(purpose)}.`,
        );
      if (names)
        sentences.push(
          lang === "it"
            ? `Per il documento, ${reference} riceve il nome del contatto, della sede e della persona che lo prepara. Restano nel documento.`
            : `For the document, ${reference} gets the names of the contact, of the branch and of the person who makes it. They stay in the document.`,
        );
      if (reads)
        sentences.push(
          lang === "it"
            ? `Con ${reference} legge anche i record aziendali ${reads.map(declared).join(", ")}.`
            : `With ${reference} it also reads the company records ${reads.map(declared).join(", ")}.`,
        );
      if (linked) {
        const types = linked.map(declared).join(", ");
        const writes = action.effects.includes("records.write");
        sentences.push(
          lang === "it"
            ? `Con ${reference} legge${writes ? " e crea" : ""} anche i record ${types}, solo quelli in cui il contatto è l’unica persona.`
            : `With ${reference} it also reads${writes ? " and creates" : ""} the records ${types}, only those in which the contact is the only person.`,
        );
      }
    }
    for (const effect of action.effects) {
      const sentence = SIDE_EFFECT[effect]?.[lang];
      if (sentence) sentences.push(sentence);
    }
    for (const ref of action.calls) (ref.startsWith("core.") ? coreCalls : otherCalls).add(ref);
  }
  if (coreCalls.size > 0) {
    const refs = joinList([...coreCalls].map(declared), lang);
    sentences.push(
      lang === "it" ? `Chiama le azioni del core ${refs}.` : `Calls core actions ${refs}.`,
    );
  }
  if (otherCalls.size > 0) {
    const refs = joinList([...otherCalls].map(declared), lang);
    sentences.push(lang === "it" ? `Chiama le azioni ${refs}.` : `Calls actions ${refs}.`);
  }
  for (const view of manifest.ui) {
    const slot = declared(view.slot);
    const line = view.lineKind
      ? lang === "it"
        ? ` per il tipo di riga ${declared(view.lineKind)}`
        : ` for line kind ${declared(view.lineKind)}`
      : "";
    sentences.push(
      lang === "it"
        ? `Aggiunge una vista nello spazio ${slot}${line}.`
        : `Adds a view to slot ${slot}${line}.`,
    );
  }
  for (const screen of manifest.screens ?? []) {
    const operations = joinList(screen.operations.map(declared), lang);
    const title = declared(screen.title[lang]);
    const [en, it] =
      screen.people === 2
        ? [
            "for one contact and, when a person chooses it in Weft, a second one. It then receives the answers about both",
            "per un contatto e, quando una persona lo sceglie in Weft, per un secondo. Allora riceve le risposte su tutti e due",
          ]
        : ["for one contact", "per un contatto"];
    const fields = screen.scene && joinList(sceneFields(screen.scene).map(declared), lang);
    const display = !fields
      ? ""
      : lang === "it"
        ? ` Può mostrare in una seconda finestra, per esempio su un televisore, questi valori: ${fields}. Controlla che nessuno dica chi è la persona.`
        : ` It can show these values in a second window, for example on a television: ${fields}. Check that none of them says who the person is.`;
    const purposes = screen.consents && joinList(screen.consents.map(declared), lang);
    const consent = !purposes
      ? ""
      : lang === "it"
        ? ` Può chiedere a Weft di aprire la domanda di consenso per ${purposes}: la persona risponde dal proprio telefono.`
        : ` It can ask Weft to open the consent question for ${purposes}: the person answers on their own phone.`;
    sentences.push(
      lang === "it"
        ? `Mostra una propria schermata a pagina intera, ${title}, ${it}. La disegna l'editore, non Weft. Può chiedere: ${operations}.${display}${consent} Quello che una persona vi scrive può essere salvato nei record del plugin. Installalo solo se ti fidi dell'editore.`
        : `Shows its own full page screen, ${title}, ${en}. The publisher draws it, not Weft. It can ask for: ${operations}.${display}${consent} What a person types there can be saved in this plugin's records. Install it only if you trust the publisher.`,
    );
  }
  for (const document of manifest.personalDocuments ?? []) {
    const title = declared(document.title[lang]);
    sentences.push(
      lang === "it"
        ? `Prepara un documento su un contatto, ${title}. Lo compone l'editore. Weft ne controlla forma e stile, lo salva com'è e lo mostra senza codice del plugin. Il contenuto può riguardare la salute. Si cancella quando la persona ritira il consenso o quando rimuovi il plugin.`
        : `Prepares a document about one contact, ${title}. The publisher composes it. Weft checks its form and style, saves it as it is and shows it without code of the plugin. The content can be about health. It is deleted when the person withdraws the consent or when you remove the plugin.`,
    );
  }
  for (const kind of manifest.imports ?? []) {
    const title = declared(kind.title[lang]);
    const resource = declared(kind.resource);
    const kept = kind.versions
      ? {
          it: "Ogni versione importata resta in un record suo, che non cambia più.",
          en: "Every imported version stays in a record of its own, which never changes.",
        }
      : {
          it: "Ogni import sostituisce il contenuto di prima.",
          en: "Each import replaces the content of before.",
        };
    sentences.push(
      lang === "it"
        ? `Il titolare può importare il file ${title}, che riempie i record ${resource} della società. ${kept.it} Il codice del plugin controlla il file e il contenuto importato prima, senza accesso ad altri dati.`
        : `The owner can import the file ${title}, which fills the company records ${resource}. ${kept.en} The code of the plugin checks the file and the content imported before, without access to other data.`,
    );
  }
  for (const kind of manifest.data.adds.lineKinds) {
    const key = declared(kind.key);
    const printable = kind.printable === true;
    sentences.push(
      lang === "it"
        ? `Aggiunge il tipo di riga ${key}${printable ? " (stampabile)" : " (senza stampa dichiarata)"}.`
        : `Adds line kind ${key}${printable ? " (printable)" : " (no printing declared)"}.`,
    );
    if (kind.check) {
      const names = joinList(
        [...kind.check.fields, ...(kind.check.parts?.fields ?? [])].map((field) =>
          declared(field.name[lang]),
        ),
        lang,
      );
      sentences.push(
        lang === "it"
          ? `Weft controlla ogni riga ${key} con le regole di questo pacchetto. Ogni riga conserva solo questi dati: ${names}.`
          : `Weft checks every line ${key} with the rules of this package. Each line keeps only this data: ${names}.`,
      );
      if (kind.check.rows.some((row) => row.is === "production"))
        sentences.push(
          lang === "it"
            ? `Un cliente può firmare una riga ${key} con una parte ancora da completare. Il testo firmato dice "da completare" per quella parte. Il documento per il fornitore aspetta finché una persona la completa sull'ordine, con una nota su chi l'ha confermata. Prodotto, misura e prezzo restano quelli firmati.`
            : `A customer can sign a line ${key} with a part that is still to complete. The signed text says "to complete" for that part. The supplier document waits until a person completes it on the order, with a note of who confirmed it. Product, size and price stay as signed.`,
        );
    }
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
      entries.map(
        ([name, version]) => `${ADDS[lang][name]} (${declared(name)}, ${declared(version)})`,
      ),
      lang,
    );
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
  return sentences;
}
