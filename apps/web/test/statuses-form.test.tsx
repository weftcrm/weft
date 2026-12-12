// SPDX-License-Identifier: AGPL-3.0-only
// The form of a status in Settings, rendered without a database: a status
// stored with a colour key from before S24b (grey, orange), as one may be
// until migration 0030, selects the hue that key became, so saving the form
// keeps its colour. Only fictional data appears.
import type { ContactStatus } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusesSection } from "../app/settings/statuses";
import { translator } from "../i18n/translate";

function status(colour: string): ContactStatus {
  return {
    id: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
    parentId: null,
    type: "open",
    readyKey: null,
    label: "In prova",
    // A key the S24 palette had, as the database may still hold it.
    colour: colour as ContactStatus["colour"],
    position: 1,
  };
}

function selected(colour: string): string[] {
  const html = renderToStaticMarkup(
    <StatusesSection t={translator("en")} statuses={[status(colour)]} answer={undefined} />,
  );
  // The first colour select is the status's own form; the next is the form
  // that adds a status.
  const start = html.indexOf('name="colour"');
  const own = html.slice(start, html.indexOf("</select>", start));
  return [...own.matchAll(/<option value="([a-z]+)" selected=""/g)].map((match) => match[1] ?? "");
}

describe("the colour of a status in its form", () => {
  it("selects the hue a key from before S24b became, never the first option", () => {
    expect(selected("orange")).toEqual(["amber"]);
    expect(selected("grey")).toEqual(["gray"]);
  });

  it("selects a key of today as it is", () => {
    expect(selected("amber")).toEqual(["amber"]);
    expect(selected("teal")).toEqual(["teal"]);
  });
});
