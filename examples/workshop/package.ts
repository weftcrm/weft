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
