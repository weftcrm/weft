#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Takes away one guard of the forms of an appointment, of a new activity and of the Agenda of a
// shop at a time and checks that a test notices
// (wiki/testing.md). It changes files of this checkout and puts them back, so run it where nobody
// else works. It needs no database.
//
//   node scripts/appointment-form-mutants.mjs [row...]
import { runMutants } from "./run-mutants.mjs";

const FORM = "apps/web/ui/appointment-forms.tsx";
const ACTIONS = "apps/web/app/contacts/actions.ts";
const PAGE = "apps/web/ui/appointment.tsx";
const KEEP = "apps/web/ui/kept-forms.tsx";
const PLAN = "apps/web/app/contacts/[id]/activities.tsx";
const WHOSE = "apps/web/app/agenda/whose.tsx";
const DESK = "apps/web/lib/desk.ts";
const LIST = "apps/web/ui/activity-list.tsx";
const test = ["apps/web", "unit", "test/appointment-form.test.tsx"];
const schedule = ["apps/web", "unit", "test/schedule-form.test.tsx"];
const shop = ["apps/web", "unit", "test/shop-agenda.test.tsx"];

const KEPT = "keeps the typed time and the open row";
const NOW = "shows how the appointment is now";
const GONE = "when the field or the row is gone";
const UNDO = "puts a refused undo in the place of the notice";
const COLLEAGUE = "keeps the chosen colleague after a refusal";
const TYPED = "keeps everything that was typed";
const WITHOUT = "asks nothing about the colleague";
const SHOPS = "asks for a shop only when there are more";
const LINKS = "keeps the shop in every link";
const NAMES = "names the colleague on each row";
const FOLLOWS = "offers who can follow it";

runMutants({
  typed: [[[FORM, "defaultValue={kept ?? value}", "defaultValue={value}"]], test, KEPT],
  open: [[[FORM, "open={answer.row === row || undefined}", ""]], test, KEPT],
  focus: [[[KEEP, "notice.current?.focus()", "undefined"]], test, KEPT],
  place: [[[FORM, "!rows.includes(row)", "true"]], test, KEPT],
  "one-row": [[[FORM, "|| answer.row !== row) return", ") return"]], test, KEPT],
  now: [[[FORM, 'answer.problem === "stale"', "false"]], test, NOW],
  fresh: [[[ACTIONS, 'revalidatePath("/agenda");', ""]], test, NOW],
  gone: [[[FORM, "!rows.includes(row)", "false"]], test, GONE],
  saved: [[[PAGE, 'key={contactRelationCursor(query?.appointmentUndo) ?? ""}', ""]], test, UNDO],
  colleague: [[[FORM, "{ defaultValue: kept }", "{}"]], test, COLLEAGUE],
  "colleague-gone": [[[FORM, "value === kept)", "value !== '')"]], test, COLLEAGUE],
  "schedule-values": [
    [[ACTIONS, 'if (typeof value === "string") values[name]', "if (false) values[name]"]],
    schedule,
    TYPED,
  ],
  "schedule-open": [[[KEEP, "open || answer.problem !== undefined", "open"]], schedule, TYPED],
  "schedule-focus": [[[KEEP, "notice.current?.focus()", "undefined"]], schedule, TYPED],
  "schedule-old": [
    [[PLAN, "{view.colleagues ? (", "{view.colleagues !== undefined ? ("]],
    schedule,
    WITHOUT,
  ],
  "one-shop": [[[WHOSE, "shops.length > 1", "shops.length > 0"]], shop, SHOPS],
  "no-shop": [[[WHOSE, "if (!first) return null;", ""]], shop, SHOPS],
  "shop-link": [[[DESK, '${shop ? `&shop=${shop}` : ""}', ""]], shop, LINKS],
  "shop-shape": [
    [
      [DESK, " || (shop && !contactRelationCursor(shop))", ""],
      [DESK, "[0-9a-f-]{36}", "[^&]+"],
    ],
    shop,
    LINKS,
  ],
  "own-names": [[[LIST, "(agenda || late ? shop :", "(agenda || late ? true :"]], shop, NAMES],
  "lost-right": [[[PAGE, "...(state.follower", "...(true"]], shop, FOLLOWS],
});
