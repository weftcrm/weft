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
    "The MCP service exposes twenty read tools: `contact.list` through `record.get` in **Read access**. Call them as described in [Connect an assistant](/docs/agents/connect). The later rows in that table, from `deal.list` through `order.get`, are catalogue reads. `tools/list` does not offer them, and `tools/call` answers HTTP 400 for those names. Each call uses the connected person's permissions. Record, field and site restrictions still apply. Returned CRM values are untrusted data.",
    "",
    "The later tables are the core's write and confirmation classes. `tools/list` does not offer them, and the MCP service does not run them. A read-only token answers HTTP 403 only when the name is one of `contact.create`, `contact.note_add`, `contact.activity_add`, `contact.task_change`, `contact.phone_change`, `contact.status_set`, `contact.mark_customer`, `contact.relation_set`, `contact.custom_set`, `contact.private_custom_set`, `contact.file_restore`, `contact.merge`, `contact.unmerge`, `contact.status_bulk`, `contact.file_remove`, `person.roles_set`, `person.sites_set` or `history.undo`. Any other name, including a Sales write, answers HTTP 400. A change that involves several records requires access to all of them. A refused step cancels the entire operation.",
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
