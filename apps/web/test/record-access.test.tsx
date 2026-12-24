// SPDX-License-Identifier: AGPL-3.0-only
// What the owner reads and approves when a plugin update gives new people a reserved record
// type, rendered without a database. Only fictional data appears.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RecordAccessApproval, readAccessReview } from "../app/settings/record-access";
import { translator } from "../i18n/translate";

const review = {
  plugin: "com.example.lab",
  installation: "6f1f7f5e-0000-4000-8000-000000000001",
  revision: "6f1f7f5e-0000-4000-8000-000000000002",
  digest: "a".repeat(64),
  operation: "update" as const,
  types: { "lab.recipe": { from: "owner" as const, to: "plugin.reserved" as const } },
};

describe("approval of new readers", () => {
  it.each(["en", "it"] as const)(
    "names the plugin, the type and the permission in %s",
    (locale) => {
      const t = translator(locale);
      const html = renderToStaticMarkup(<RecordAccessApproval t={t} review={review} />);
      expect(html).toContain("com.example.lab");
      expect(html).toContain("lab.recipe");
      expect(html).toContain(t("settings.team.term.reserved"));
      expect(html).toContain('name="access"');
      expect(html).toContain("required");
      expect(html).not.toContain("checked");
    },
  );

  it("reads back only a complete review", () => {
    expect(readAccessReview(JSON.stringify(review))).toEqual(review);
    for (const value of [
      undefined,
      null,
      "",
      "yes",
      "null",
      "{}",
      JSON.stringify({ ...review, types: {} }),
      JSON.stringify({ ...review, plugin: 1 }),
      JSON.stringify({ ...review, installation: undefined }),
      JSON.stringify({ ...review, revision: undefined }),
      JSON.stringify({ ...review, digest: undefined }),
      JSON.stringify({ ...review, operation: "restore" }),
      JSON.stringify({ ...review, types: { "lab.recipe": { from: "owner" } } }),
      JSON.stringify({ ...review, types: { "lab.recipe": { from: "owner", to: "contact.name" } } }),
      JSON.stringify({
        ...review,
        types: { "lab.recipe": { from: "contact.name", to: "plugin.reserved" } },
      }),
      JSON.stringify({ ...review, plugin: "x".repeat(20_000) }),
    ])
      expect(readAccessReview(value)).toBeUndefined();
  });
});
