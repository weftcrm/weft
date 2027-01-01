// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import type { FieldControlKind } from "./field-value";
import type { ValueField } from "./value-rows";

/** What a person did to one field, with the revision of the field they were looking at. */
export interface ValueEdit {
  readonly typed: string | null;
  /** The name of the field, for when the page no longer has it. */
  readonly label?: string;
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

export interface FormVersion {
  readonly id: string;
  readonly name: string;
  readonly fields: readonly ValueField[];
}

export interface ValuesDraft {
  readonly owner: string;
  readonly edits: Readonly<Record<string, ValueEdit>>;
  /** How the last save ended. Why a field was left is in its edit. */
  readonly result: "saved" | "left" | "discarded" | null;
  /** The person lost a field they were changing, at the last save or after it. */
  readonly lost: boolean;
  /** Why the last save of a record was refused as a whole. */
  readonly answer?: string | undefined;
  /** Where a new record goes: what was chosen or shown when the draft started. It never changes
   * by itself, also when the page no longer offers it. */
  readonly site?: string | undefined;
  /** With its fields, so that a version that is gone still shows what was typed. */
  readonly version?: FormVersion | undefined;
}

const Context = createContext<ReturnType<typeof useStored> | null>(null);

function useStored() {
  return useState<ValuesDraft | null>(null);
}

function useDraft() {
  const local = useStored();
  return useContext(Context) ?? local;
}

// The other forms of the page of a contact or of a record lead to the same page with a new query.
// The layout survives that, and the edits with it. Nothing goes into browser storage.
export function ContactValuesDraft({ children }: { children: ReactNode }) {
  return <Context.Provider value={useStored()}>{children}</Context.Provider>;
}

/** Forgets the draft of a contact that is gone. True when it had changes that were not saved. */
export function useForgottenDraft(): boolean {
  const [stored, set] = useDraft();
  const [had] = useState(() => Object.values(stored?.edits ?? {}).some((edit) => edit.changed));
  useEffect(() => set(null), [set]);
  return had;
}

export function useValuesDraft(owner: string) {
  const [stored, set] = useDraft();
  const empty: ValuesDraft = { owner, edits: {}, result: null, lost: false };
  type Change = (draft: ValuesDraft) => Partial<ValuesDraft>;
  /** Changes the draft of this owner. A late answer about another one changes nothing. */
  const update = (next: Change) =>
    set((previous) => (previous?.owner === owner ? { ...previous, ...next(previous) } : previous));
  return {
    draft: stored?.owner === owner ? stored : empty,
    update,
    /** The first edit starts the draft of this owner in place of any other. */
    edit: (next: Change) =>
      set((previous) => {
        const draft = previous?.owner === owner ? previous : empty;
        return { ...draft, ...next(draft) };
      }),
    /** Changes some edits, or drops them without a patch, and the rest of the draft with them. */
    change: (
      ids: readonly string[],
      patch: Partial<ValueEdit> | null,
      rest?: Partial<ValuesDraft>,
    ) =>
      update(({ edits }) => ({
        ...rest,
        edits: Object.fromEntries(
          Object.entries(edits).flatMap(([id, edit]) =>
            !ids.includes(id) ? [[id, edit]] : patch ? [[id, { ...edit, ...patch }]] : [],
          ),
        ),
      })),
  };
}
