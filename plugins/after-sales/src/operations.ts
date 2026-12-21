// SPDX-License-Identifier: AGPL-3.0-only
export const AFTER_SALES = "com.weft.after-sales";
export type Kind = "delivery" | "ticket";
export type State = "open" | "assigned" | "scheduled" | "delivered" | "resolved" | "cancelled";

export function operations(kind: Kind, state: State): string[] {
  switch (state) {
    case "open":
      return ["assign", "cancel"];
    case "assigned":
      return kind === "ticket"
        ? ["assign", "schedule", "resolve", "cancel"]
        : ["assign", "schedule", "cancel"];
    case "scheduled":
      return [
        "assign",
        "schedule",
        "unschedule",
        kind === "ticket" ? "resolve" : "deliver",
        "cancel",
      ];
    case "resolved":
      return kind === "ticket" ? ["reopen"] : [];
    default:
      return [];
  }
}
