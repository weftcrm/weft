// SPDX-License-Identifier: AGPL-3.0-only
// A synthetic card of an exact number of bytes: checked line kinds, a page and a connector.
const both = (it: string, en = it) => ({ it, en });
const LABEL = 40;
const VALUES = 32;
const FIELDS = 12;

/** One shelf in one piece. The same rules in a small card and in a large one. */
export const SHELF = {
  name: both("Mensola", "Shelf"),
  text: both("Mensola {model} {width} cm", "Shelf {model} {width} cm"),
  fields: [
    {
      key: "model",
      name: both("Modello", "Model"),
      values: { oak: both("Rovere", "Oak"), pine: both("Pino", "Pine") },
    },
    { key: "width", name: both("Larghezza", "Width"), min: 60, max: 120 },
  ],
  item: ["model", "width"],
  rows: [{ when: { width: { min: 60, max: 120 } } }],
};

const kind = (key: string, check: unknown) => ({
  key,
  schema: "./schemas/shelf.json",
  capability: "sales.quotes",
  version: "1.0.0",
  printable: true,
  itemRef: "price",
  check,
});

/** A kind of about 46 KB. Every label can lose bytes, down to one. */
function filler(index: number, labels: { it: string; en: string }[]) {
  const fields = Array.from({ length: FIELDS }, (_, field) => ({
    key: `f${field}`,
    name: both(`Campo ${field}`, `Field ${field}`),
    values: Object.fromEntries(
      Array.from({ length: VALUES }, (_, value) => {
        const label = both("a".repeat(LABEL), "b".repeat(LABEL));
        labels.push(label);
        return [`v${value}`, label];
      }),
    ),
  }));
  return kind(`carpentry.extra${index}`, {
    name: both("Altro", "Other"),
    text: both("Altro", "Other"),
    fields,
    item: ["f0"],
    rows: [{ when: { f0: { in: ["v0"] } } }],
  });
}

export function largeCard(bytes: number, version = "1.0.0", id = "com.example.shelves") {
  const labels: { it: string; en: string }[] = [];
  const lineKinds = [kind("carpentry.shelf", SHELF)];
  const card = {
    format: 2,
    id,
    version,
    publisher: "bottega",
    engines: { weft: ">=0.1.1 <1.0.0" },
    requiresCapabilities: { "sales.quotes": "1.0.0" },
    providesCapabilities: {},
    data: { adds: { recordTypes: [], lineKinds }, grants: [], export: false, search: [] },
    actions: [],
    events: { emits: [], subscribes: [] },
    ui: [
      {
        slot: "contact.detail.tab",
        kind: "declarative",
        view: "./views/shelves.json",
        content: {
          title: both("Mensole", "Shelves"),
          messages: { it: { open: "Apri" }, en: { open: "Open" } },
          blocks: [{ component: "button", label: "open" }],
        },
      },
    ],
    connectors: [
      {
        id: "timber",
        baseUrl: "https://timber.example.test",
        methods: ["GET"],
        paths: ["/items"],
        secretRef: "timber",
        maxBodyKb: 1,
      },
    ],
  };
  const size = () => Buffer.byteLength(JSON.stringify(card));
  while (size() < bytes) lineKinds.push(filler(lineKinds.length, labels));
  let extra = size() - bytes;
  for (const label of labels)
    for (const locale of ["it", "en"] as const) {
      const cut = Math.min(extra, LABEL - 1);
      label[locale] = label[locale].slice(cut);
      extra -= cut;
    }
  if (extra !== 0) throw Error(`no card of ${bytes} bytes`);
  return card;
}
