// SPDX-License-Identifier: AGPL-3.0-only
// Regenerate from packages/core with node src/tools/docs.ts
import { writeFileSync } from "node:fs";
import { catalogue, exclusions } from "./catalogue.ts";
import { PAGE_BOUNDS } from "./cursor.ts";

export const toolsPage = new URL(
  "../../../../docs/site/content/docs/agents/tools.mdx",
  import.meta.url,
);

export function renderTools() {
  const sections = (["read", "write", "confirm"] as const).map((risk) => {
    const title = {
      read: "Read access",
      write: "Changes without a confirmation step",
      confirm: "Changes that require confirmation",
    }[risk];
    return [
      `## ${title}`,
      "",
      "| Tool | Inputs | Required permission | Effect |",
      "| --- | --- | --- | --- |",
      ...catalogue
        .filter((row) => row.risk === risk)
        .map((row) => `| \`${row.name}\` | ${row.inputs} | ${row.grants} | ${row.effect} |`),
    ].join("\n");
  });
  return [
    "---",
    "title: Assistant tool catalogue",
    "description: How Weft classifies operations, permissions and confirmation requirements.",
    "---",
    "",
    "# Assistant tool catalogue",
    "",
    "This reference describes the access rules in the core. This version has no assistant endpoint. The operations below cannot be called by external apps.",
    "",
    "Each operation uses the person's permissions. Record, field and site restrictions still apply. A change that involves several records requires access to all of them. A refused step cancels the entire operation.",
    "",
    `The page size defaults to ${PAGE_BOUNDS.defaultSize} records and has a maximum of ${PAGE_BOUNDS.maxSize}. A page may contain up to ${PAGE_BOUNDS.bytes / 1024} KiB. A cursor expires after ${PAGE_BOUNDS.lifetimeMs / 60000} minutes and belongs to one connection and query.`,
    "",
    sections.join("\n\n"),
    "",
    "## Outside the catalogue",
    "",
    ...exclusions.map((item) => `- ${item.reason}`),
    "",
  ].join("\n");
}
if (import.meta.main) writeFileSync(toolsPage, renderTools());
