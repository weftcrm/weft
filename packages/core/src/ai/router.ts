// SPDX-License-Identifier: AGPL-3.0-only
import type { AiSettings, aiBudget } from "./budget.ts";

type Region = AiSettings["region"];
type Payment =
  | { kind: "credits"; id: string; maximum: number; budget: ReturnType<typeof aiBudget> }
  | { kind: "own-key" | "local" }
  | { kind: "personal"; connectionActive: () => Promise<boolean> };

/** One server-selected adapter. A refusal or an uncertain result never tries another provider.
 * Callers must authorize each subject before dispatch. No subject access is granted here.
 * Direct personal connections have their own policy, outside generic cloud routing. */
export async function routeAi<T>(request: {
  payment: Payment;
  health: boolean;
  /** Recheck sites, consents and any registered exception for this specific destination. */
  authorizeHealth?: (region: Region | "local") => Promise<boolean>;
  /** A separate, live owner decision for a confidential own-key destination. */
  authorizePrivateTransfer?: () => Promise<boolean>;
  selected?: Region;
  acknowledged?: boolean;
  /** Provider ID from the acknowledged settings revision. */
  selectedProvider?: string;
  provider: {
    id?: string;
    region: Region | "local";
    send: () => Promise<{ value: T; cost: number }>;
  };
}): Promise<T> {
  const { payment, health, provider, selected = "EU", acknowledged } = request;
  const { region, send } = provider;
  if (typeof health !== "boolean") throw new Error("ai_policy");
  if (health && (await request.authorizeHealth?.(region)) !== true) throw new Error("ai_policy");
  if (payment.kind === "personal") {
    if ((await payment.connectionActive()) !== true) throw new Error("ai_policy");
  } else if (payment.kind === "local") {
    if (region !== "local") throw new Error("ai_policy");
  } else {
    if (
      region !== selected ||
      (region !== "EU" &&
        (region !== "US" ||
          acknowledged !== true ||
          (health &&
            (payment.kind !== "own-key" ||
              (await request.authorizePrivateTransfer?.()) !== true)) ||
          !provider.id ||
          request.selectedProvider !== provider.id))
    )
      throw new Error("ai_policy");
    if (payment.kind === "credits") {
      const { id, maximum, budget } = payment;
      if (!(await budget.reserve(id, maximum, region, health, provider.id)))
        throw new Error("ai_budget");
      // A lost response leaves the maximum held for reconciliation.
      const result = await send();
      if (!(await budget.settle(id, result.cost))) throw new Error("ai_unsettled");
      return result.value;
    }
    if (payment.kind !== "own-key") throw new Error("ai_policy");
  }
  return (await send()).value;
}
