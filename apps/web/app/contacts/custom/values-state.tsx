// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { createContext, type ReactNode, useContext, useState } from "react";
import type { FieldControlKind } from "../../records/field-value";

/** What a person did to one field, with the revision of the field they were looking at. */
export interface ValueEdit {
  readonly typed: string | null;
  readonly kind: FieldControlKind;
  readonly revision: string;
  /** Whether it differs from the saved value of that revision. */
  readonly changed: boolean;
  /** The person left the field, so its problems can be shown. */
  readonly left?: boolean;
  /** The answer to the last save of this field. */
  readonly answer?: string | undefined;
}

export interface ValuesDraft {
  readonly owner: string;
  readonly edits: Readonly<Record<string, ValueEdit>>;
  readonly result: "saved" | "discarded" | "fix" | null;
}

const Context = createContext<ReturnType<typeof useStored> | null>(null);

function useStored() {
  return useState<ValuesDraft | null>(null);
}

// The other forms of the contact redirect to the same page with a new query. The layout
// survives that, and the edits with it. Nothing goes into browser storage.
export function ContactValuesDraft({ children }: { children: ReactNode }) {
  return <Context.Provider value={useStored()}>{children}</Context.Provider>;
}

export function useValuesDraft(owner: string) {
  const local = useStored();
  const [stored, set] = useContext(Context) ?? local;
  const empty: ValuesDraft = { owner, edits: {}, result: null };
  function update(next: (draft: ValuesDraft) => Partial<ValuesDraft>) {
    set((previous) => {
      const draft = previous?.owner === owner ? previous : empty;
      return { ...draft, ...next(draft) };
    });
  }
  /** Changes some edits, or drops them where `patch` gives none. */
  function each(ids: readonly string[], patch: Partial<ValueEdit> | null) {
    return ({ edits }: ValuesDraft) => ({
      edits: Object.fromEntries(
        Object.entries(edits).flatMap(([id, edit]) =>
          !ids.includes(id) ? [[id, edit]] : patch ? [[id, { ...edit, ...patch }]] : [],
        ),
      ),
    });
  }
  return {
    draft: stored?.owner === owner ? stored : empty,
    update,
    mark: (ids: readonly string[], patch: Partial<ValueEdit>) => update(each(ids, patch)),
    drop: (ids: readonly string[], result: ValuesDraft["result"]) =>
      update((draft) => ({ ...each(ids, null)(draft), result })),
  };
}
