// SPDX-License-Identifier: AGPL-3.0-only
// The guide lists all that a personal document may hold: the lists must be those of the check.
import { readFileSync } from "node:fs";
import {
  DOCUMENT_ATTRIBUTES,
  DOCUMENT_LIMITS,
  DOCUMENT_PROBLEMS,
  DOCUMENT_TAGS,
  MAX_DOCUMENT_BYTES,
  MAX_DRAWINGS_BYTES,
  MAX_FONT_BYTES,
  MAX_STYLE_BYTES,
  STYLE_COUNTS,
  STYLE_FUNCTIONS,
  STYLE_LIMITS,
  STYLE_PSEUDO,
  STYLE_UNITS,
  STYLE_VALUES,
  STYLE_WORDS,
} from "@weft/plugin-manifest";
import { describe, expect, it } from "vitest";

describe("the guide on personal documents", () => {
  const guide = readFileSync(
    new URL("../../../docs/site/content/docs/developers/plugins.mdx", import.meta.url),
    "utf8",
  );
  const block = (title: string) =>
    guide.split(`\`\`\`text title="${title}"\n`)[1]?.split("\n```")[0]?.split("\n");
  const common = (tags: readonly string[]) =>
    (DOCUMENT_ATTRIBUTES[tags[0] as string] ?? []).filter((attribute) =>
      tags.every((tag) => DOCUMENT_ATTRIBUTES[tag]?.includes(attribute)),
    );

  it("names every element and attribute that Weft accepts, and no other", () => {
    const { html, svg } = DOCUMENT_TAGS;
    expect(block("Elements")).toEqual([`page: ${html.join(" ")}`, `drawing: ${svg.join(" ")}`]);
    expect(block("Attributes")).toEqual([
      `every page element: ${common(html).join(" ")}`,
      `every drawing element: ${common(svg).join(" ")}`,
      ...[...html, ...svg].flatMap((tag) => {
        const shared = common(html.includes(tag) ? html : svg);
        const own = DOCUMENT_ATTRIBUTES[tag]?.filter((name) => !shared.includes(name));
        return own?.length ? [`${tag}: ${own.join(" ")}`] : [];
      }),
    ]);
  });

  it("names every property, function, unit and pseudo class of the style", () => {
    expect(block("Properties with fixed words")).toEqual(
      Object.entries(STYLE_WORDS).map(([property, words]) => `${property}: ${words.join(" ")}`),
    );
    expect(block("Other parts of the style")).toEqual([
      `whole numbers to 100: ${STYLE_COUNTS.join(" ")}`,
      `values: ${STYLE_VALUES.join(" ")}`,
      `functions: ${STYLE_FUNCTIONS.join(" ")}`,
      `units: ${STYLE_UNITS.join(" ")}`,
      `selectors: ${STYLE_PSEUDO.join(" ")}`,
    ]);
  });

  it("gives the limits and explains every problem", () => {
    const kib = (bytes: number) => `${bytes / 1024} KiB`;
    expect(block("Limits")).toEqual([
      `document: ${kib(MAX_DOCUMENT_BYTES)}`,
      `drawings of the package: ${kib(MAX_DRAWINGS_BYTES)}`,
      `style: ${kib(MAX_STYLE_BYTES)}`,
      `fonts of one document: ${kib(MAX_FONT_BYTES)}`,
      ...Object.entries(DOCUMENT_LIMITS).map(([key, value]) => `${key}: ${value}`),
      ...Object.entries(STYLE_LIMITS).map(([key, value]) => `style ${key}: ${value}`),
    ]);
    for (const [code, sentence] of Object.entries(DOCUMENT_PROBLEMS))
      expect(guide).toContain(`| \`${code}\` | ${sentence} |`);
  });
});
