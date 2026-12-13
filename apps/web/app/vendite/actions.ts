// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import { redirect } from "next/navigation";
import { runVendite } from "./run";

const ACTION = "sales.products.list@1";

/** The page boundary. The result is a stable code, never a thrown page. */
export async function tryVendite(): Promise<void> {
  const code = await runVendite(ACTION);
  redirect(`/vendite?code=${encodeURIComponent(code)}`);
}
