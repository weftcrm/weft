// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import type { FieldControlKind } from "../../records/field-value";

/** What a person did to one field, with the revision of the field they were looking at. */
export interface ValueEdit {
  readonly typed: string | null;
  /** The control it was typed in. Another one would read the same text in another way. */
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
  /** `part` is a save that left some fields to check. */
  readonly result: "saved" | "discarded" | "merged" | "fix" | "part" | null;
  /** The person lost a field while they were changing it. Nothing else of it is kept. */
  readonly lost?: boolean;
}

const Context = createContext<ReturnType<typeof useStored> | null>(null);

function useStored() {
  return useState<ValuesDraft | null>(null);
}

function useDraft() {
  const local = useStored();
  return useContext(Context) ?? local;
}

const unsaved = (draft: ValuesDraft | null) =>
  Object.entries(draft?.edits ?? {}).filter(([, edit]) => edit.changed);

// The other forms of the contact redirect to the same page with a new query. The layout
// survives that, and the edits with it. Nothing goes into browser storage.
export function ContactValuesDraft({ children }: { children: ReactNode }) {
  return <Context.Provider value={useStored()}>{children}</Context.Provider>;
}

/** Forgets the draft of a contact that is gone. True when it had changes that were not saved. */
export function useForgottenDraft(): boolean {
  const [stored, set] = useDraft();
  const [had] = useState(() => unsaved(stored).length > 0);
  useEffect(() => set(null), [set]);
  return had;
}

export function useValuesDraft(owner: string) {
  const [stored, set] = useDraft();
  const empty: ValuesDraft = { owner, edits: {}, result: null };
  type Change = (draft: ValuesDraft) => Partial<ValuesDraft>;
  /** Changes the draft of this contact. A late answer about another one changes nothing. */
  const update = (next: Change) =>
    set((previous) => (previous?.owner === owner ? { ...previous, ...next(previous) } : previous));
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
    /** The first edit starts the draft of this contact in place of any other. */
    edit: (next: Change) =>
      set((previous) => {
        const draft = previous?.owner === owner ? previous : empty;
        return { ...draft, ...next(draft) };
      }),
    mark: (ids: readonly string[], patch: Partial<ValueEdit>) => update(each(ids, patch)),
    drop: (ids: readonly string[], result: ValuesDraft["result"]) =>
      update((draft) => ({ ...each(ids, null)(draft), result })),
    /** Forgets fields the person cannot fill in any more, and only remembers that some changed. */
    lose: (ids: readonly string[]) =>
      update((draft) => ({
        ...each(ids, null)(draft),
        lost: draft.lost || unsaved(draft).some(([id]) => ids.includes(id)),
      })),
    /**
     * Takes over the draft of the contact that was merged into this one. The fields are the same.
     * Each edit keeps the revision it started from, so another value here is a conflict to solve.
     */
    adopt: (from: string) =>
      set((previous) => {
        if (previous?.owner !== from) return previous;
        const edits = unsaved(previous).map(
          ([id, edit]) => [id, { ...edit, left: false, answer: undefined }] as const,
        );
        return {
          owner,
          edits: Object.fromEntries(edits),
          result: edits.length ? "merged" : null,
          lost: previous.lost ?? false,
        };
      }),
  };
}
