// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { CustomFieldAccess } from "@weft/core";
import type { RecordSchema } from "@weft/core/record-schema";
import { createContext, type ReactNode, useContext, useState } from "react";
import type { DraftField } from "./field-draft";

/** How a publication ended. */
export interface DraftAnswer {
  readonly answer: string;
  /** The field that is the reason. */
  readonly field?: string;
  /** The reason is the name of the type. It stands beside that name. */
  readonly name?: true;
}

interface Draft {
  /** null until the first edit: the rows then follow what is published. */
  rows: DraftField[] | null;
  /** The id of the first row. A new draft starts after the ids of the last one. */
  first: number;
  active: number | null;
  /** The name of a new record type. */
  name: string;
  access: CustomFieldAccess;
  role: "owner" | "sales";
  raw: string | null;
  origin: { version: number | string; base: RecordSchema | null; schema: string } | null;
  result: DraftAnswer | null;
}

const EMPTY: Draft = {
  rows: null,
  first: 0,
  active: null,
  name: "",
  access: "team",
  role: "owner",
  raw: null,
  origin: null,
  result: null,
};

function useDrafts() {
  return useState<Readonly<Record<string, Draft>>>({});
}

const Context = createContext<ReturnType<typeof useDrafts> | null>(null);

// The other forms of the page redirect back to the same route with a new query.
// The layout survives that navigation. Nothing goes into browser storage.
export function FieldDrafts({ children }: { children: ReactNode }) {
  const state = useDrafts();
  return <Context.Provider value={state}>{children}</Context.Provider>;
}

/** The draft of one person for one thing, both named by `owner`. */
export function useFieldDraft(owner: string, start: (first: number) => DraftField[]) {
  // A page can also be rendered on its own, without a router.
  const local = useDrafts();
  const [drafts, set] = useContext(Context) ?? local;
  const stored = drafts[owner] ?? EMPTY;
  const rows = stored.rows ?? start(stored.first);
  function update(patch: Partial<Draft>) {
    set((all) => ({ ...all, [owner]: { ...(all[owner] ?? EMPTY), ...patch } }));
  }
  function reset(result: DraftAnswer | null = null) {
    const first = Math.max(...rows.map((row) => row.id)) + 1;
    set((all) => ({ ...all, [owner]: { ...EMPTY, first, result } }));
  }
  return { draft: { ...stored, rows, active: stored.active ?? rows.length - 1 }, update, reset };
}

export type FieldDraft = ReturnType<typeof useFieldDraft>;
