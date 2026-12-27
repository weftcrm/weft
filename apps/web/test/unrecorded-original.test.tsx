// SPDX-License-Identifier: AGPL-3.0-only
// The pages that name an imported original say when nobody recorded who produced it.
import type { ConsentOption } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ConsentControls } from "../app/contacts/[id]/consent";
import { modelChoices } from "../lib/model-assets";
import { ModelPicker } from "../ui/model-viewer";

const WORDS = { it: "Autore non registrato", en: "Author not recorded" };
const signed = { id: "00000000-0000-4000-8000-000000000001", name: "signed.pdf" };
const unknown = { id: "00000000-0000-4000-8000-000000000002", name: "scan.pdf" };
const times = (html: string, words: string) => html.split(words).length - 1;

it("says it on the consent card, only next to the file that lacks its author", () => {
  const card = (originals: ConsentOption["originals"], locale: "it" | "en") =>
    renderToStaticMarkup(
      <ConsentControls
        subject="person"
        option={
          {
            plugin: "p",
            pluginId: "p",
            purpose: "use",
            question: "?",
            status: "yes",
            originals,
          } as never
        }
        family={[]}
        locale={locale}
      />,
    );
  for (const locale of ["it", "en"] as const) {
    const html = card([signed, { ...unknown, authorNotRecorded: true }], locale);
    expect(times(html, WORDS[locale])).toBe(1);
    expect(html.indexOf(WORDS[locale])).toBeGreaterThan(html.indexOf("scan.pdf"));
    expect(html.indexOf("scan.pdf")).toBeGreaterThan(html.indexOf("signed.pdf"));
    expect(card([signed], locale)).not.toContain(WORDS[locale]);
  }
});

it("says it above the model that is shown", () => {
  const asset = { mediaType: "application/octet-stream", byteSize: 1 };
  const block = { component: "model", format: "obj" } as never;
  const picker = (declared: boolean) =>
    renderToStaticMarkup(
      <ModelPicker
        resolved={modelChoices(
          [
            {
              ...asset,
              id: unknown.id,
              displayName: "a.obj",
              ...(declared ? { authorNotRecorded: true as const } : {}),
            },
            { ...asset, id: signed.id, displayName: "b.obj" },
          ],
          block,
        )}
        label="Model"
        description="Model"
        empty="Empty"
        format="obj"
        locale="it"
      />,
    );
  expect(times(picker(true), WORDS.it)).toBe(1);
  expect(picker(false)).not.toContain(WORDS.it);
});
