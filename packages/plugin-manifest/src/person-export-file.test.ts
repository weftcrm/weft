// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import { MAX_PERSON_EXPORT_BYTES } from "./person-export.ts";
import { checkPersonExportFile } from "./person-export-file.ts";
import { MANIFEST_SCHEMA, PERSON_EXPORT_FILE_SCHEMA } from "./schema.ts";
import { summarize } from "./summary.ts";
import { TOUCHED_DATA } from "./touches.ts";
import { checkManifest } from "./validate.ts";

const ajv = new Ajv2020({ allErrors: true, strict: true });
const cardSchema = ajv.compile(MANIFEST_SCHEMA as AnySchema);
const fileSchema = ajv.compile(PERSON_EXPORT_FILE_SCHEMA as AnySchema);
const type = "bottega.bed";
const said = (en: string, it = en) => ({ en, it });
const file = {
  version: 1,
  words: { width: said("Width", "Larghezza"), bed: said("Bed for two", "Letto per due") },
  records: [
    {
      resource: type,
      title: "bed",
      owner: "first",
      fields: [
        { path: "left", name: "width", unit: "cm" },
        { path: "right", name: "width", unit: "cm", owner: "second" },
        { path: "side", name: said("Side", "Lato"), values: { l: "width" } },
      ],
      withheld: [
        { path: "first", as: "technical" },
        { path: "score", as: "company", name: "width", why: said("It sorts.", "Ordina.") },
      ],
      kept: said("The law asks for it.", "Lo chiede la legge."),
    },
  ],
};
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const card = (data: object) => ({
  format: 2,
  id: "com.example.beds",
  version: "1.0.0",
  publisher: "bottega",
  engines: { weft: ">=0.1.0 <1.0.0" },
  requiresCapabilities: {},
  providesCapabilities: {},
  data: { adds: { recordTypes: [type] }, grants: [], export: false, search: [], ...data },
  actions: [],
  events: { subscribes: [], emits: [] },
  ui: [],
  jobs: [],
});
const naming = (text: string) =>
  card({ personExportFile: { file: "./person-export.json", digest: digest(text) } });
function read(text: string) {
  const checked = checkManifest(naming(text));
  if (!checked.ok) throw Error(JSON.stringify(checked.issues));
  return checkPersonExportFile(checked.manifest, Buffer.from(text));
}

it("puts the shared words in place and follows every rule of a description in the card", () => {
  const text = JSON.stringify(file);
  expect(fileSchema(file), JSON.stringify(fileSchema.errors)).toBe(true);
  const result = read(text);
  if (!result.ok) throw Error(JSON.stringify(result.issues));
  expect(result.text).toBe(text);
  expect(result.manifest.data.personExportFile).toBeUndefined();
  expect(result.manifest.data.personExport?.records[0]).toMatchObject({
    title: file.words.bed,
    fields: [
      { path: "left", name: file.words.width },
      { path: "right", name: file.words.width, owner: "second" },
      { path: "side", values: { l: file.words.width } },
    ],
  });
  expect(summarize(result.manifest, "it")).toContain("Letto per due");
  for (const [change, code] of [
    [{ records: [{ ...file.records[0], title: "sofa" }] }, "export_word"],
    [{ records: [{ ...file.records[0], title: "constructor" }] }, "export_word"],
    [{ records: [{ ...file.records[0], resource: "bottega.sofa" }] }, "reference"],
    [{ version: 2 }, "value"],
    [{ words: { width: { en: "Width" } } }, "required"],
    [{ more: 1 }, "unknown"],
  ] as const) {
    const refused = read(JSON.stringify({ ...file, ...change }));
    expect(refused.ok, JSON.stringify(change)).toBe(false);
    if (!refused.ok) {
      expect(refused.issues[0]?.path, code).toMatch(/^personExport/);
      if (code === "export_word") expect(refused.issues[0]?.code).toBe(code);
    }
  }
  for (const broken of [
    "",
    "[]",
    "{",
    `{"version":1,"version":1,"records":[]}`,
    " ".repeat(MAX_PERSON_EXPORT_BYTES + 1),
  ])
    expect(read(broken).ok, broken.slice(0, 40)).toBe(false);
  // A short key must not grow into a text that no card could hold.
  const long = said("x".repeat(400));
  const fields = (from: number) =>
    Array.from({ length: 128 }, (_, i) => ({
      path: `f${from}x${i}`,
      name: said("a"),
      values: Object.fromEntries(Array.from({ length: 40 }, (_, k) => [`c${k}`, "w"])),
    }));
  const large = {
    version: 1,
    words: { w: said(long.en.slice(0, 200)) },
    records: [{ resource: type, title: said("T"), fields: fields(0), kept: said("K") }],
  };
  expect(JSON.stringify(large).length).toBeLessThan(MAX_PERSON_EXPORT_BYTES);
  expect(read(JSON.stringify(large)).ok).toBe(false);
});

it("lets a card name the file or hold the description, not both", () => {
  const text = JSON.stringify(file);
  expect(cardSchema(naming(text))).toBe(true);
  const { words: _words, ...rest } = file;
  const held = {
    ...rest,
    records: [
      {
        resource: type,
        title: said("Bed"),
        fields: [{ path: "w", name: said("W") }],
        kept: said("Law."),
      },
    ],
  };
  expect(checkManifest(card({ personExport: held })).ok).toBe(true);
  const both = card({
    personExport: held,
    personExportFile: { file: "./person-export.json", digest: digest(text) },
  });
  expect(checkManifest(both)).toMatchObject({
    ok: false,
    issues: [{ code: "duplicate", path: "manifest.data.personExportFile" }],
  });
  for (const wrong of [
    { file: "./other.json", digest: digest(text) },
    { file: "./person-export.json", digest: "0" },
    { file: "./person-export.json" },
  ]) {
    expect(cardSchema(card({ personExportFile: wrong }))).toBe(false);
    expect(checkManifest(card({ personExportFile: wrong })).ok).toBe(false);
  }
});

it("describes what a plugin touches and gives nothing with it", () => {
  const touches = {
    reads: ["contacts"],
    writes: ["own"],
    outside: ["https://api.example.test", "chosen"],
  };
  const checked = checkManifest(card({ touches }));
  if (!checked.ok) throw Error(JSON.stringify(checked.issues));
  expect(cardSchema(card({ touches }))).toBe(true);
  expect(checked.manifest.data.grants).toEqual([]);
  expect(checked.summary.en).toContain("Its publisher states that it reads contacts");
  expect(checked.summary.en).toContain("This statement gives no permission.");
  for (const wrong of [
    { ...touches, reads: ["everything"] },
    { ...touches, reads: ["contacts", "contacts"] },
    { ...touches, outside: ["http://api.example.test"] },
    { ...touches, outside: ["https://api.example.test/path"] },
    { ...touches, outside: ["https://user@api.example.test"] },
    { ...touches, outside: ["https://api.example.test\n"] },
    { reads: [], writes: [] },
  ]) {
    expect(cardSchema(card({ touches: wrong })), JSON.stringify(wrong)).toBe(false);
    expect(checkManifest(card({ touches: wrong })).ok, JSON.stringify(wrong)).toBe(false);
  }
  expect(TOUCHED_DATA).toContain("own");
});

it("checks the file beside the card from the command line", () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "weft-export-"));
  const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const err = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const text = JSON.stringify(file);
    const path = join(dir, "manifest.json");
    writeFileSync(path, JSON.stringify(naming(text)));
    expect(runCli(["plugin", "check", path])).toBe(1);
    expect(err).toHaveBeenLastCalledWith(expect.stringContaining("[file_missing] personExport"));
    writeFileSync(join(dir, "person-export.json"), `${text} `);
    expect(runCli(["plugin", "check", path])).toBe(1);
    expect(err).toHaveBeenLastCalledWith(expect.stringContaining("[export_file] personExport"));
    writeFileSync(join(dir, "person-export.json"), text);
    expect(runCli(["plugin", "check", path])).toBe(0);
    expect(out).toHaveBeenLastCalledWith(expect.stringContaining("Letto per due"));
  } finally {
    out.mockRestore();
    err.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
