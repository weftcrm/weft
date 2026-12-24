// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The same executable package is signed per installation in both application tests. */
export function workshopFiles(directory: string, executable = true) {
  const manifest = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"));
  if (executable) for (const view of manifest.ui) delete view.content.flow.binding;
  const proof = "workshop.proof",
    state = "workshop.state",
    source = "workshop.sample",
    catalog = "workshop.stock";
  manifest.data.adds.companyRecordTypes = [proof, state, source, catalog];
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
  };
}

/** The files of a package with one full page screen, which the tests draw themselves. */
export function withScreen<T extends { "manifest.json": string }>(
  files: T,
  script = "weft.opened;\n",
  style = "body { margin: 0 }\n",
) {
  const manifest = JSON.parse(files["manifest.json"]);
  manifest.screens = [
    {
      id: "guide",
      title: { en: "Panel guide", it: "Guida ai pannelli" },
      script: "./screens/guide.js",
      style: "./screens/guide.css",
      operations: ["workshop.estimate@1"],
    },
  ];
  return {
    ...files,
    "manifest.json": JSON.stringify(manifest),
    "screens/guide.js": script,
    "screens/guide.css": style,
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
