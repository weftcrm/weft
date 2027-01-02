// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { commands } from "../app/settings/automation/compose/commands";

// Rows are independent of the command implementation. Columns are
// unchanged, tested, edited, edited and tested. A stale page always stops.
const person = { mine: true, service: false, hold: null, blocked: false, paused: true };
const service = { ...person, mine: false, service: true };
const testOnly = ["try"];
const create = ["try", "create"];
const edit = ["try", "edit"];
const activate = ["try", "activate"];
const rows = [
  ["new", null, create, create, create, create],
  ["paused", person, testOnly, activate, testOnly, edit],
  ["active", { ...person, paused: false }, testOnly, testOnly, testOnly, edit],
  ["another person", { ...person, mine: false }, testOnly, testOnly, testOnly, edit],
  ["blocked event", { ...person, blocked: true }, testOnly, testOnly, testOnly, edit],
  ["service running", { ...service, paused: false }, testOnly, testOnly, testOnly, edit],
  ["service paused", service, testOnly, testOnly, testOnly, edit],
  ["review", { ...service, hold: "review" }, testOnly, testOnly, testOnly, edit],
  ["withdrawn", { ...service, hold: "revoked" }, testOnly, testOnly, testOnly, edit],
  ["backlog", { ...service, hold: "backlog", blocked: true }, testOnly, testOnly, testOnly, edit],
  ["closed", { ...person, mine: false, hold: "closed" }, testOnly, testOnly, testOnly, edit],
  ["declined", { ...service, hold: "declined" }, testOnly, testOnly, testOnly, edit],
  ["access lost", { ...service, hold: "access" }, testOnly, testOnly, testOnly, edit],
] as const;
it.each(rows)(
  "offers only the reviewed commands for %s",
  (_state, rule, clean, tested, changed, both) => {
    expect(commands(rule, false, false, false)).toEqual(clean);
    expect(commands(rule, false, true, false)).toEqual(tested);
    expect(commands(rule, true, false, false)).toEqual(changed);
    expect(commands(rule, true, true, false)).toEqual(both);
    for (const dirty of [true, false])
      for (const trial of [true, false]) expect(commands(rule, dirty, trial, true)).toEqual([]);
  },
);
