// SPDX-License-Identifier: AGPL-3.0-only
// The guide lists all that a personal document may hold: the lists must be those of the check.
import { readFileSync } from "node:fs";
import {
  checkDocumentStyle,
  checkPersonalDocument,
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
  THEME_COLORS,
  THEME_VARIABLES,
  type ThemeColor,
} from "@weft/plugin-manifest";
import { DEFAULT_THEME, LABELS, MODES, ratio, SWATCHES, themeCorrection } from "@weft/theme";
import { describe, expect, it } from "vitest";
import { pluginTheme } from "../src/plugin-theme.ts";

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

  it("lets the style say what the guide says, and nothing next to it", () => {
    const style = (declaration: string) => checkDocumentStyle(`p{${declaration}}`).ok;
    const every = new Set(
      (block("Properties with fixed words") ?? []).flatMap(
        (line) => line.split(": ")[1]?.split(" ") ?? [],
      ),
    );
    for (const line of block("Properties with fixed words") ?? []) {
      const [property, words] = line.split(": ") as [string, string];
      const named = words.split(" ");
      for (const word of [...every, '""', '"a"', "inherit", "var(--a)", ""])
        expect(style(`${property}:${word}`), `${property}:${word}`).toBe(named.includes(word));
    }
    for (const property of block("Other parts of the style")?.[0]?.split(": ")[1]?.split(" ") ?? [])
      expect(
        [100, 101].map((n) => style(`${property}:${n}`)),
        property,
      ).toEqual([true, false]);
  });

  it("refuses every name that the guide keeps for Weft", () => {
    expect(guide).toContain("Classes, ids, shapes, clips and variables cannot start with `weft`.");
    const found = (body: unknown[], more: object = {}) =>
      checkPersonalDocument({ lang: "en", body: [["h1", "Plan"], ...body], ...more }).ok;
    const drawing = (node: unknown) => ["svg", { viewBox: [0, 0, 1, 1], "aria-label": "x" }, node];
    const rect = [["rect"]];
    for (const [name, free] of [
      ["own", true],
      ["weft", false],
      ["weft-a", false],
      ["weftish", false],
    ] as const)
      expect(
        [
          found([["p", { class: name }, "x"]]),
          found([["p", { class: `a ${name}` }, "x"]]),
          found([["p", { id: name }, "x"]]),
          found([["p", { vars: { [name]: 1 } }, "x"]]),
          found([drawing(["shape", { name }])], { shapes: { [name]: rect } }),
          found([drawing(["g", { clip: name }])], { clips: { [name]: rect } }),
          checkDocumentStyle(`.${name}{color:red}`).ok,
          checkDocumentStyle(`p{--${name}:1px}`).ok,
          checkDocumentStyle(`p{color:var(--${name})}`).ok,
        ],
        name,
      ).toEqual(Array(9).fill(free));
  });

  it("names the look of the company, and every pair that it promises can be read", () => {
    expect(block("Colours of the theme")).toEqual([THEME_COLORS.join(" ")]);
    for (const name of THEME_VARIABLES.slice(THEME_COLORS.length)) expect(guide).toContain(name);
    const promised = (title: string) =>
      (block(title) ?? []).flatMap((line) => {
        const [front, back] = line.split(" on ").map((names) => names.split(" ")) as [
          ThemeColor[],
          ThemeColor[],
        ];
        return front.flatMap((f) => back.map((b) => [f, b] as const));
      });
    const [text, parts] = ["Pairs with contrast 4.5 to 1", "Pairs with contrast 3 to 1"].map(
      promised,
    );
    expect([text?.length, parts?.length]).toEqual([41, 11]);
    // Every colour of a coarse grid that the owner could save, with each label, and the ready ones.
    const steps = ["00", "33", "66", "99", "CC", "FF"];
    const grid = steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `#${r}${g}${b}`)));
    let themes = 0;
    for (const accent of [...grid, ...SWATCHES.map(({ hex }) => hex)])
      for (const label of LABELS) {
        if (!themeCorrection(accent, label).canApply) continue;
        themes++;
        for (const mode of MODES) {
          const { colors } = pluginTheme({ ...DEFAULT_THEME, accent, label }, mode);
          for (const [pairs, least] of [
            [text, 4.5],
            [parts, 3],
          ] as const)
            for (const [front, back] of pairs ?? [])
              expect(
                ratio(colors[front], colors[back]),
                `${accent} ${label} ${mode}: ${front} on ${back}`,
              ).toBeGreaterThanOrEqual(least);
        }
      }
    expect(themes).toBeGreaterThan(100);
    // Hundreds of themes take some seconds, and longer on a busy machine.
  }, 60_000);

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
