// SPDX-License-Identifier: AGPL-3.0-only
// The list on the contact and the warning before a plugin is removed with documents of people.
import type { PersonalDocumentEntry, PluginInstallation } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PersonalDocuments } from "../app/contacts/[id]/personal-documents";
import { PluginsSection } from "../app/settings/plugins";
import { submitPluginAction } from "../app/settings/plugins-actions";
import { translator } from "../i18n/translate";

const mocks = vi.hoisted(() => ({ change: vi.fn(), counts: vi.fn(), redirect: vi.fn() }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  changePlugin: mocks.change,
  personalDocumentCounts: mocks.counts,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("../lib/visitor", () => ({ refuseRestricted: vi.fn(), requirePerson: vi.fn() }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/database", () => ({ businessPool: () => "pool", pluginHostPool: () => "jobs" }));

const PLUGIN = "com.example.panels";
const time = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

describe("the documents of a contact", () => {
  const entry: PersonalDocumentEntry = {
    id: "0f5b9c1e-1111-4222-8333-444455556666",
    plugin_id: PLUGIN,
    title: { en: "Panel plan", it: "Schema dei pannelli" },
    lang: "it",
    created_at: new Date("2026-03-04T10:00:00Z"),
  };
  const show = (documents: readonly PersonalDocumentEntry[], locale: "en" | "it" = "en") =>
    renderToStaticMarkup(
      <PersonalDocuments locale={locale} contact="c-1" documents={documents} time={time} />,
    );

  it("links each one by its title and date, and says when its language is another", () => {
    const html = show([entry]);
    expect(html).toContain(`href="/contacts/c-1/documents/${entry.id}"`);
    expect(html).toContain('aria-label="Open Panel plan, Mar 4, 2026"');
    expect(html).toContain("in Italian");
    expect(show([entry], "it")).toContain("Schema dei pannelli");
    expect(show([entry], "it")).not.toContain("in italiano");
  });

  it("says nothing on a contact without one", () => {
    expect(show([])).toBe("");
  });
});

describe("the removal of a plugin that holds documents", () => {
  const remove = async (fields: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({
      operation: "uninstall",
      plugin: PLUGIN,
      ...fields,
    }))
      form.set(name, value);
    await submitPluginAction(form);
    return mocks.redirect.mock.lastCall?.[0];
  };
  beforeEach(() => {
    mocks.change.mockReset().mockResolvedValue({ answer: "uninstalled" });
    mocks.counts.mockReset().mockResolvedValue(new Map([[PLUGIN, 3]]));
    mocks.redirect.mockReset();
  });

  it("waits for a confirmation, and asks for none when there is nothing to lose", async () => {
    // The database compares the number, in the transaction that removes the plugin.
    mocks.change.mockImplementation(async (...given) => ({
      answer: given[5].documents === 3 ? "uninstalled" : "documents",
    }));
    for (const documents of [undefined, "no", "yes", "2", "4", "3.0", "-3", "03"])
      expect(await remove({ ...(documents !== undefined && { documents }) }), documents).toContain(
        "pluginAnswer=documents",
      );
    expect(await remove()).toContain(`pluginOpen=${PLUGIN}`);
    expect(await remove({ documents: "3" })).toContain("pluginAnswer=uninstalled");
    expect(mocks.redirect.mock.lastCall?.[0]).not.toContain("pluginOpen");
  });

  it("gives the number beside the button, and one form with a box to tick", () => {
    const plugin = {
      plugin_id: PLUGIN,
      version: "1.0.0",
      publisher: "bottega",
      state: "enabled",
      retain_until: null,
    } satisfies PluginInstallation;
    const show = (count: number, answer?: string) =>
      renderToStaticMarkup(
        <PluginsSection
          t={translator("en")}
          locale="en"
          plugins={[plugin]}
          failures={[]}
          screenless={[]}
          documents={new Map(count ? [[PLUGIN, count]] : [])}
          barrier="barrier_ready"
          answer={answer}
          issue={undefined}
        />,
      );
    const forms = (html: string) =>
      html.split("<form").filter((form) => form.includes('value="uninstall"'));
    const [form, ...more] = forms(show(3));
    expect(more).toEqual([]);
    expect(form).toContain("3 documents about people");
    expect(form).toMatch(/<input type="checkbox" required="" name="documents" value="3"/);
    expect(form).not.toContain('value="disable"');
    expect(forms(show(1))[0]).toContain("1 document about a person");
    expect(forms(show(0))).toHaveLength(1);
    expect(show(0)).not.toContain('name="documents"');
    expect(show(3, "documents")).toContain("The plugin was not removed");
  });
});
