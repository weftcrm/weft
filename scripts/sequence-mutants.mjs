#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Takes away one guard of the hidden sequence controls at a time and checks that a test notices
// (wiki/testing.md). It changes files of this checkout and puts them back, so run it where nobody
// else works. It needs DATABASE_URL.
//
//   node scripts/sequence-mutants.mjs [row...]
import { runMutants } from "./run-mutants.mjs";

const CORE = "packages/core/src/conversations.ts";
const PAGE = "apps/web/app/settings/channels/page.tsx";
const page = ["apps/web", "unit", "test/settings-channels.test.tsx"];
const db = ["packages/core", "db", "test/db/conversations.db.test.ts"];

const HIDDEN = "hides the sequences while no active line";
const SHOWN = "shows the sequences again with the first real line";
const ENROLLED = "keeps the sequences while an enrollment runs";
const REMINDERS = "keeps the reminders of the appointments";
const KEY = "(?:mail|wa|web)_[0-9a-f]{32}$/";

runMutants({
  "always-shown": [[[PAGE, "channels.some(isConnectedLine)", "true"]], page, HIDDEN],
  "never-shown": [[[PAGE, "channels.some(isConnectedLine)", "false"]], page, SHOWN],
  "every-line": [
    [[PAGE, "channels.some(isConnectedLine)", "channels.every(isConnectedLine)"]],
    page,
    SHOWN,
  ],
  off: [[[CORE, "line.active && /^", "/^"]], page, HIDDEN],
  "short-key": [[[CORE, KEY, "(?:mail|wa|web)_/"]], page, HIDDEN],
  "no-mail": [[[CORE, KEY, KEY.replace("mail|", "")]], page, SHOWN],
  "no-business": [[[CORE, KEY, KEY.replace("|wa|", "|")]], page, SHOWN],
  "no-web": [[[CORE, KEY, KEY.replace("|web", "")]], page, SHOWN],
  "with-the-reminders": [
    [
      [
        PAGE,
        "reminders: setup.reminders",
        "reminders: channels.some(isConnectedLine) ? setup.reminders : null",
      ],
    ],
    page,
    REMINDERS,
  ],
  "still-active": [
    [[PAGE, 'state === "active" || state === "paused"', 'state === "paused"']],
    page,
    ENROLLED,
  ],
  "still-paused": [
    [[PAGE, 'state === "active" || state === "paused"', 'state === "active"']],
    page,
    ENROLLED,
  ],
  "already-stopped": [
    [[PAGE, 'state === "active" || state === "paused"', "state"]],
    page,
    ENROLLED,
  ],
  "other-key-mail": [
    [[CORE, KEY, KEY.replace("mail", "box")]],
    db,
    "is set up by the owner, with a purpose for the consent",
  ],
  "other-key-web": [
    [[CORE, KEY, KEY.replace("|web", "|page")]],
    db,
    "isolates Web sessions and fences replay",
  ],
  "imported-line": [
    [[CORE, "/^(?:mail|wa|web)_[0-9a-f]{32}$/.test(line.lineKey)", 'line.kind !== "simulated"']],
    db,
    "imports historical conversation archives",
  ],
});
