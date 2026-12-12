// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const unicodeVersion = "17.0.0";
const source = `https://www.unicode.org/Public/${unicodeVersion}/ucd/`;
const files = [
  [
    "extracted/DerivedGeneralCategory.txt",
    "d62e5bab70ca74f099343f71224fa051cb1fdd61a1ab45c0488c44cfc0b6102e",
  ],
  ["DerivedCoreProperties.txt", "24c7fed1195c482faaefd5c1e7eb821c5ee1fb6de07ecdbaa64b56a99da22c08"],
  ["PropList.txt", "130dcddcaadaf071008bdfce1e7743e04fdfbc910886f017d9f9ac931d8c64dd"],
];
const snapshotHash = "a69d27cb9737fa04d5c0083c696e30062875ef9898d5dce967e7bd66619a4b57";
const categories = /^(?:[LNPSM][a-z]|Zs|Default_Ignorable_Code_Point|Variation_Selector)$/;

function readPinned(path, digest) {
  const contents = readFileSync(path);
  if (createHash("sha256").update(contents).digest("hex") !== digest) {
    throw new Error(`Unexpected SHA-256 for ${path}`);
  }
  return contents.toString("utf8");
}

function records(text) {
  return text.split(/\r?\n/).flatMap((line) => {
    const [range, property] = line
      .split("#", 1)[0]
      .split(";")
      .map((part) => part.trim());
    return categories.test(property ?? "") ? [[range, property]] : [];
  });
}

function extract(directory) {
  const rows = files.flatMap(([file, digest]) =>
    records(readPinned(join(directory, file), digest)),
  );
  return [
    `# Selected Unicode ${unicodeVersion} UCD records from ${source}`,
    "# See packages/plugin-ui/UNICODE-LICENSE.txt.",
    ...rows.map(([range, property]) => `${range};${property}`),
    "",
  ].join("\n");
}

const visible = 1;
const mark = 2;
const space = 4;
const ignorable = 8;
const variation = 16;

function classify(rows) {
  const points = new Uint8Array(0x110000);
  for (const [range, property] of rows) {
    const [start, end = start] = range.split("..").map((value) => Number.parseInt(value, 16));
    const bit =
      property === "Default_Ignorable_Code_Point"
        ? ignorable
        : property === "Variation_Selector"
          ? variation
          : property === "Zs"
            ? space
            : property.startsWith("M")
              ? mark
              : visible;
    for (let point = start; point <= end; point++) points[point] |= bit;
  }
  points[0x2800] |= ignorable;
  return points;
}

function renderClass(name, points, accepts) {
  const escapedPoint = (point) => `\\u{${point.toString(16)}}`;
  const lines = [];
  let line = "";
  let start;
  for (let point = 0; point <= points.length; point++) {
    if (point < points.length && accepts(points[point])) {
      start ??= point;
    } else if (start !== undefined) {
      const end = point - 1;
      const range =
        start === end ? escapedPoint(start) : `${escapedPoint(start)}-${escapedPoint(end)}`;
      if (line.length + range.length > 95) {
        lines.push(line);
        line = "";
      }
      line += range;
      start = undefined;
    }
  }
  lines.push(line);
  const items = lines.map((value) => `  ${JSON.stringify(value)},`).join("\n");
  return `export const ${name} = \`[\${[\n${items}\n].join("")}]\`;`;
}

function generate(rows) {
  const points = classify(rows);
  return [
    "// SPDX-License-Identifier: MIT AND Unicode-3.0",
    `// Generated from Unicode ${unicodeVersion} UCD data at ${source}`,
    "// Inputs: DerivedGeneralCategory.txt, DerivedCoreProperties.txt and PropList.txt.",
    "// See UNICODE-LICENSE.txt at the package root and tools/generate-view-characters.mjs.",
    "// VISIBLE is L, N, P or S. MARK is M. SPACE is Zs. Each set excludes",
    "// Default_Ignorable_Code_Point and U+2800. MARK keeps Variation_Selector.",
    "// The sets exclude unassigned code points until this snapshot is updated.",
    "",
    renderClass("VISIBLE", points, (bits) => bits & visible && !(bits & ignorable)),
    "",
    renderClass("MARK", points, (bits) => bits & mark && (!(bits & ignorable) || bits & variation)),
    "",
    renderClass("SPACE", points, (bits) => bits & space && !(bits & ignorable)),
    "",
  ].join("\n");
}

const [mode, input] = process.argv.slice(2);
if (!input || !["--ucd", "--extract", "--snapshot"].includes(mode) || process.argv.length !== 4) {
  throw new Error(
    "Usage: node tools/generate-view-characters.mjs (--ucd <directory> | --extract <directory> | --snapshot <file>)",
  );
}
const snapshot = mode === "--snapshot" ? readPinned(input, snapshotHash) : extract(input);
process.stdout.write(mode === "--extract" ? snapshot : generate(records(snapshot)));
