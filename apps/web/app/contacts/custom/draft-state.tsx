// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { CustomFieldAccess } from "@weft/core";
import type { RecordSchema } from "@weft/core/record-schema";
import { createContext, type ReactNode, useContext, useState } from "react";
import { blankField, type DraftField } from "../../records/field-draft";

interface Draft {
  person: string;
  rows: DraftField[];
  active: number;
  access: CustomFieldAccess;
  role: "owner" | "sales";
  raw: string | null;
  origin: { version: number; base: RecordSchema; schema: string } | null;
  result: string | null;
}

function empty(person: string, id = 0): Draft {
  return {
    person,
    rows: [blankField(id)],
    active: 0,
    access: "team",
    role: "owner",
    raw: null,
    origin: null,
    result: null,
  };
}

function useDraftState() {
  return useState<Draft | null>(null);
}

const Context = createContext<ReturnType<typeof useDraftState> | null>(null);

// Other settings forms redirect back to the same route with a new query.
// The layout survives that navigation. Nothing goes into browser storage.
export function SettingsDraft({ children }: { children: ReactNode }) {
  const state = useDraftState();
  return <Context.Provider value={state}>{children}</Context.Provider>;
}

export function useContactDraft(person: string) {
  // The settings page can also be rendered on its own, without a router.
  const local = useDraftState();
  const [stored, set] = useContext(Context) ?? local;
  const draft = stored?.person === person ? stored : empty(person);
  function update(patch: Partial<Omit<Draft, "person">>) {
    set((previous) => ({ ...(previous?.person === person ? previous : empty(person)), ...patch }));
  }
  function reset(saved = false) {
    set({
      ...empty(person, Math.max(...draft.rows.map((row) => row.id)) + 1),
      result: saved ? "saved" : null,
    });
  }
  return { draft, update, reset };
}
