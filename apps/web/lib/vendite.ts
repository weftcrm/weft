// SPDX-License-Identifier: AGPL-3.0-only
// The Sales menu appears only after the default-on install and the barrier
// both allow it. A public page and a person who cannot manage plugins get no
// menu and no error.
import { ensureVendite } from "@weft/core";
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
    const result = await ensureVendite(pool, companyId, actor);
    if (!result.menu) return [];
    return [{ href: "/vendite", label: "nav.vendite", keys: ["G", "V"] }];
  } catch (error) {
    console.error("vendite.menu", error instanceof Error ? error.name : "error");
    return [];
  }
}
