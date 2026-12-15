// SPDX-License-Identifier: AGPL-3.0-only
"use client";
export function PrintView({ label }: { label: string }) {
  return (
    <button className="button sales-print" type="button" onClick={() => window.print()}>
      {label}
    </button>
  );
}
