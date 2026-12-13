// SPDX-License-Identifier: AGPL-3.0-only
// The Sales menu follows the app.menu slot and the barrier. Managing plugins
// is not required. A public page gets no menu and no error.
import { ensureVendite, venditeMenu } from "@weft/core";
import { viewer } from "../app/contacts/read";
import type { ShellSection } from "../ui/shell";
import { instanceCompanyId } from "./company";
import { businessPool } from "./database";

export async function venditeShell(): Promise<readonly ShellSection[]> {
  const actor = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (!actor || !pool || companyId === undefined) return [];
  try {
    await ensureVendite(pool, companyId, actor);
  } catch (error) {
    console.error("vendite.menu", error instanceof Error ? error.name : "error");
  }
  try {
    if (!(await venditeMenu(pool, companyId, actor))) return [];
    return [{ href: "/vendite", label: "nav.vendite", keys: ["G", "V"] }];
  } catch (error) {
    console.error("vendite.menu", error instanceof Error ? error.name : "error");
    return [];
  }
}
