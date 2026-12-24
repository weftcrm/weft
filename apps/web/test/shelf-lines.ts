// SPDX-License-Identifier: AGPL-3.0-only

const values = (names: Record<string, [string, string]>) =>
  Object.fromEntries(Object.entries(names).map(([key, [it, en]]) => [key, { it, en }]));

/** The sample plugin with a kind of quote line that sells shelves by model and width. */
export function withShelfLines<Files extends { "manifest.json": string }>(files: Files) {
  const manifest = JSON.parse(files["manifest.json"]);
  manifest.requiresCapabilities["sales.quotes"] = "^1";
  manifest.data.adds.lineKinds = [
    {
      key: "workshop.shelf",
      schema: "./schemas/shelf.json",
      capability: "sales.quotes",
      version: "1.0.0",
      printable: true,
      itemRef: "price",
      check: {
        name: { it: "Mensola", en: "Shelf" },
        text: { it: "Mensola {model} {width} cm", en: "Shelf {model} {width} cm" },
        fields: [
          {
            key: "model",
            name: { it: "Modello", en: "Model" },
            values: values({ oak: ["Rovere", "Oak"], pine: ["Pino", "Pine"] }),
          },
          {
            key: "width",
            name: { it: "Larghezza (cm)", en: "Width (cm)" },
            min: 60,
            max: 120,
          },
        ],
        item: ["model", "width"],
        rows: [{ when: {} }],
      },
    },
  ];
  return {
    ...files,
    "manifest.json": JSON.stringify(manifest),
    "schemas/shelf.json": "{}",
  };
}
