// SPDX-License-Identifier: AGPL-3.0-only

/** The contact tab selected in this document. Updated in the click that
 * selects it, so the header can drop a primary action before the next paint. */
let current = "";
const listeners = new Set<() => void>();

export function recordTab(): string {
  return current;
}

export function setRecordTab(next: string): void {
  if (current === next) return;
  current = next;
  for (const listener of listeners) listener();
}

export function subscribeRecordTab(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
