// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The package with `shelf.json`: a kind of quote line with declared rules, and a screen that
 * proposes such lines. It needs a plugin that provides quotes, so it is not in the plain sample.
 */
export function withShelf<Files extends { "manifest.json": string }>(
  directory: string,
  files: Files,
) {
  const read = (name: string) => readFileSync(join(directory, name), "utf8");
  const manifest = JSON.parse(files["manifest.json"]);
  const shelf = JSON.parse(read("shelf.json"));
  Object.assign(manifest.requiresCapabilities, shelf.requiresCapabilities);
  manifest.data.adds.lineKinds = shelf.lineKinds;
  manifest.screens.push(...shelf.screens);
  return {
    ...files,
    "manifest.json": JSON.stringify(manifest),
    "schemas/shelf.json": read("schemas/shelf.json"),
    "screens/shelf.js": read("screens/shelf.js"),
  };
}

/** The same executable package is signed per installation in both application tests. */
export function workshopFiles(directory: string, executable = true) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  if (executable) for (const view of manifest.ui) delete view.content.flow.binding;
  const proof = "workshop.proof",
    state = "workshop.state",
    source = "workshop.sample",
    catalog = "workshop.stock";
  manifest.data.adds.companyRecordTypes.push(proof, state, source);
  manifest.data.companySchemas = {
    ...manifest.data.companySchemas,
    [proof]: { immutable: true },
    [state]: {
      visibility: "all",
      publicFields: { use: "text", ref: "text", withdrawn: "boolean", when: "timestamp" },
    },
    [source]: { visibility: "all" },
  };
  manifest.data.consentEvidence = {
    proof,
    state,
    purposes: ["archive"],
    fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn", revokedAt: "when" },
  };
  const self = {
    question: "Possiamo conservare le note del rilievo?",
    explanation: "Useremo le note per preparare i pannelli.",
    decline: "Se scegli No, puoi continuare con le misure manuali.",
    detail: "Le note sono facoltative. Puoi cambiare la scelta in qualsiasi momento.",
    yes: "Hai autorizzato le note del rilievo.",
    no: "Non useremo le note per nuovi rilievi.",
  };
  manifest.data.consentRequests = {
    archive: {
      version: "1",
      self,
      parent: {
        ...self,
        explanation:
          "Confermi di avere il consenso dell’altro genitore per conservare le note del rilievo.",
      },
      soleParent: { ...self, explanation: "Confermi di poter decidere da solo per il minore." },
      internalDeclaration: true,
    },
  };
  for (const resource of [proof, state, source, catalog]) {
    if (resource !== catalog)
      manifest.data.grants.push({
        resource,
        op: "read",
        fields: ["record_key", "label", "value", "version"],
      });
    manifest.data.grants.push({ resource, op: "create", fields: ["record_key", "label", "value"] });
    if (resource !== catalog)
      manifest.data.grants.push({ resource, op: "link", fields: ["subject"] });
    if (resource === state)
      manifest.data.grants.push({ resource, op: "update", fields: ["label", "value"] });
  }
  for (const view of manifest.ui.slice(0, 2)) {
    view.content.messages.en.manual = "Manual measurements only";
    view.content.messages.it.manual = "Solo misure manuali";
    Object.assign(view.content.flow, { purpose: "archive", manual: "manual", source });
  }
  // The survey note and the side B note on the line each need their own person's consent.
  for (const view of manifest.ui.slice(0, 2))
    view.content.flow.blocks.find((b: { name: string }) => b.name === "note").protected = true;
  if (executable)
    Object.assign(manifest.ui[1].content.flow, {
      inspect: "workshop.measure@1",
      extension: "workshop.panel",
      propose: "workshop.measure@1",
    });
  manifest.ui[0].content.flow.catalog = catalog;
  manifest.ui[2].content.flow.catalog = catalog;
  return {
    "manifest.json": JSON.stringify(manifest),
    "plugin.mjs": readFileSync(join(directory, "plugin.mjs"), "utf8"),
    "screens/guide.css": readFileSync(join(directory, "screens/guide.css"), "utf8"),
    "screens/guide.js": readFileSync(join(directory, "screens/guide.js"), "utf8"),
  };
}

/** The files of a package with `shelf.json` that also makes the sheets of an order: for the
 * customer, for production and for a supplier. */
export function withSheets<T extends { "manifest.json": string }>(files: T) {
  const manifest = JSON.parse(files["manifest.json"]);
  for (const id of ["workshop.order", "workshop.production"])
    manifest.actions.push({ id, version: 1, risk: "read", effects: [] });
  manifest.documents = {
    orderDocument: "workshop.order@1",
    productionDocument: "workshop.production@1",
    // The same operation answers for a supplier, with approved words and numbers only.
    supplierSheet: "workshop.production@1",
    supplierRows: [
      "Rovere",
      "Oak",
      "Pino",
      "Pine",
      "Finitura: olio",
      "Finish: oil",
      "Finitura: grezza",
      "Finish: raw",
    ],
    supplierNumbers: { Larghezza: "cm", Width: "cm" },
  };
  return { ...files, "manifest.json": JSON.stringify(manifest) };
}

/** The files of a package that also makes one personal document, the plan of the panels. */
export function withDocument<T extends { "manifest.json": string }>(files: T, directory: string) {
  const manifest = JSON.parse(files["manifest.json"]);
  manifest.personalDocuments = [
    {
      id: "plan",
      title: { en: "Panel plan", it: "Schema dei pannelli" },
      style: "./documents/plan.css",
      drawings: "./documents/plan.json",
    },
  ];
  manifest.actions.push({
    id: "workshop.plan",
    version: 1,
    risk: "internal_write",
    effects: [],
    interactive: {
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["lang", "width", "pieces"],
        properties: {
          lang: { type: "string", maxLength: 2, enum: ["en", "it"] },
          width: { type: "number", minimum: 10, maximum: 500 },
          pieces: { type: "integer", minimum: 1, maximum: 8 },
        },
      },
      document: "plan",
      purpose: "archive",
    },
  });
  return {
    ...files,
    "manifest.json": JSON.stringify(manifest),
    "documents/plan.css": readFileSync(join(directory, "documents/plan.css"), "utf8"),
    "documents/plan.json": readFileSync(join(directory, "documents/plan.json"), "utf8"),
  };
}

/** The files of a package whose owner can import the rates of the workshop from a file. */
export function withImport<T extends { "manifest.json": string }>(files: T) {
  const manifest = JSON.parse(files["manifest.json"]);
  const rates = "workshop.rates";
  manifest.data.adds.companyRecordTypes.push(rates);
  manifest.data.companySchemas[rates] = { scope: "company", access: "owner" };
  manifest.data.grants.push(
    { resource: rates, op: "read", fields: ["value", "version"] },
    { resource: rates, op: "create", fields: ["record_key", "label", "value"] },
    { resource: rates, op: "update", fields: ["value"] },
  );
  manifest.actions.push({ id: "workshop.check_rates", version: 1, risk: "read", effects: [] });
  manifest.imports = [
    {
      id: "rates",
      title: { en: "Workshop rates", it: "Tariffe di laboratorio" },
      resource: rates,
      key: "current",
      maxBytes: 4096,
      check: "workshop.check_rates@1",
      fields: {
        oak: { en: "Oak, per metre", it: "Rovere, al metro" },
        ash: { en: "Ash, per metre", it: "Frassino, al metro" },
        hour: { en: "Hour of work", it: "Ora di lavoro" },
      },
      refusals: {
        not_a_rate: {
          en: "Write a number greater than zero.",
          it: "Scrivi un numero maggiore di zero.",
        },
        unknown_field: {
          en: "The file has a field that this plugin does not know.",
          it: "Il file ha un campo che questo plugin non conosce.",
        },
      },
    },
  ];
  return { ...files, "manifest.json": JSON.stringify(manifest) };
}
