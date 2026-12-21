// SPDX-License-Identifier: AGPL-3.0-only
export const ACTIVE_CUSTOMERS = "com.weft.active-customers";

// Input is one authorized row per contact. A null date is the directory callback fallback.
export interface Candidate {
  id: string;
  name: string;
  scheduled: string | null;
  day: string | null;
  today: string;
}

export function callsToday(rows: readonly Candidate[]) {
  return rows
    .filter((row) => row.day === null || row.day <= row.today)
    .map(({ id, name, scheduled, day, today }) => {
      const reason = day === null ? "callback" : day < today ? "overdue" : "today";
      return { id, name, scheduled, reason } as const;
    })
    .sort((a, b) => {
      const priority = { overdue: 0, today: 1, callback: 2 };
      return (
        priority[a.reason] - priority[b.reason] ||
        compare(a.scheduled ?? "", b.scheduled ?? "") ||
        compare(a.id, b.id)
      );
    });
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
