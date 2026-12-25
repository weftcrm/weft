// SPDX-License-Identifier: MIT

/** The words for the data of a shop that a plugin can say it reads or writes. */
export const TOUCHED_LABELS = {
  contacts: { en: "contacts", it: "i contatti" },
  statuses: { en: "contact statuses", it: "gli stati dei contatti" },
  activities: { en: "appointments, calls and tasks", it: "appuntamenti, chiamate e attività" },
  consents: { en: "consents", it: "i consensi" },
  refusals: {
    en: "requests to receive no more messages",
    it: "le richieste di non ricevere più messaggi",
  },
  messages: { en: "messages with customers", it: "i messaggi con i clienti" },
  sequences: { en: "automatic messages", it: "i messaggi automatici" },
  attachments: { en: "files and attachments", it: "file e allegati" },
  notifications: { en: "notifications to the team", it: "gli avvisi alla squadra" },
  products: { en: "products", it: "i prodotti" },
  prices: { en: "prices", it: "i prezzi" },
  deals: { en: "deals", it: "le trattative" },
  quotes: { en: "quotes", it: "i preventivi" },
  orders: { en: "orders", it: "gli ordini" },
  payments: { en: "payments", it: "i pagamenti" },
  after_sales: { en: "after-sales cases", it: "le pratiche di post-vendita" },
  documents: { en: "documents about people", it: "documenti sulle persone" },
  assistant: {
    en: "what people ask the assistant, with the data of the answer",
    it: "le richieste all’assistente, con i dati della risposta",
  },
  own: { en: "its own records", it: "i propri dati" },
} as const;
export type TouchedData = keyof typeof TOUCHED_LABELS;
export const TOUCHED_DATA = Object.keys(TOUCHED_LABELS) as readonly TouchedData[];

const data = {
  type: "array",
  maxItems: TOUCHED_DATA.length,
  uniqueItems: true,
  items: { enum: TOUCHED_DATA },
} as const;

export const TOUCHES_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reads", "writes", "outside"],
  properties: {
    reads: data,
    writes: data,
    outside: {
      type: "array",
      maxItems: 16,
      uniqueItems: true,
      items: {
        type: "string",
        minLength: 6,
        maxLength: 200,
        // An https origin, or the word for an address that the company sets.
        pattern:
          "^(?:chosen|https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])(?![\\s\\S])",
      },
    },
  },
} as const;

/**
 * What a plugin says that it reads, writes and talks to. It only describes: grants, actions and
 * connectors give the rights, and nothing that runs reads this.
 */
export interface ManifestTouches {
  readonly reads: readonly TouchedData[];
  readonly writes: readonly TouchedData[];
  readonly outside: readonly string[];
}
