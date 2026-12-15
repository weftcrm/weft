// SPDX-License-Identifier: AGPL-3.0-only
import type { HistoryKind } from "@weft/core";

export function historyPath(kind: HistoryKind, id: string): string {
  switch (kind) {
    case "contact":
      return `/contacts/${id}?`;
    case "contact_status":
      return `/settings?historyStatus=${id}&`;
    case "record_type":
      return `/records?type=${id}&`;
    case "record":
      return `/records?record=${id}&`;
    case "company_theme":
      return "/settings/appearance?";
    case "deal":
      return `/vendite/deals?deal=${id}&`;
    case "deal_stage":
      return `/vendite/deals?stages=1&stage=${id}&`;
    case "quote":
      return `/vendite/quotes/${id}?`;
  }
}
