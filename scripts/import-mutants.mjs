#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Takes away one guard of the import of settings files at a time and checks that a test notices
// (wiki/testing.md). It changes files of this checkout and puts them back, so run it where nobody
// else works. It needs DATABASE_URL.
//
//   node scripts/import-mutants.mjs [row...]
import { runMutants } from "./run-mutants.mjs";

const CARD = "packages/plugin-manifest/src/imports.ts";
const VALIDATE = "packages/plugin-manifest/src/validate.ts";
const PLUGINS = "packages/core/src/plugins.ts";
const CHECK = "packages/core/src/plugin-runner/import-check.ts";
const IMPORT = "packages/core/src/plugin-runner/settings-import.ts";
const RUNNER = "packages/core/src/plugin-runner/index.ts";
const SQL = "packages/core/migrations/0139_settings_import.sql";
const ROUTE = "apps/web/app/settings/plugins/import/route.ts";
const FORM = "apps/web/app/settings/plugin-import-form.tsx";

const card = ["packages/plugin-manifest", "unit", "src/imports.test.ts"];
const check = ["packages/core", "unit", "test/plugin-import-check.test.ts"];
const db = ["packages/core", "db", "test/db/settings-import.db.test.ts"];
const route = ["apps/web", "unit", "test/plugin-import-route.test.ts"];
const form = ["apps/web", "unit", "test/plugin-import-form.test.tsx"];

const COMPANY = "fills only a company type";
const NOTHING = "checked by a read action";
const DROPPED = "is dropped whole";
const AGAIN = "asks a new exam when";
const OWNER = "answers the same to everybody but the owner";
const LATE = "asks a new exam when something changes after";
const KEEPS = "adds a fixed record for each version";
const OLDER = "respects the records of an older form";
const PROVED = "proves the session, the owner and the plugin";

/** Each row: the edits [file, from, to], where its tests are, and the title that must fail. */
runMutants({
  "eight-kinds": [[[CARD, "maxItems: MAX_IMPORTS", "maxItems: 99"]], card, "is closed and bounded"],
  "16-kib": [
    [[CARD, "maximum: MAX_IMPORT_BYTES", "maximum: 99_999"]],
    card,
    "is closed and bounded",
  ],
  "company-scope": [
    [
      [
        VALIDATE,
        'schema?.scope !== "company" ||\n      schema.access',
        "!schema ||\n      schema.access",
      ],
    ],
    card,
    COMPANY,
  ],
  "not-reserved": [[[VALIDATE, 'schema.access === "plugin.reserved" ||\n', ""]], card, COMPANY],
  grants: [
    [
      [
        VALIDATE,
        'grant.op === op &&\n            grant.resource === resource &&\n            "fields" in grant',
        'grant.resource === resource && "fields" in grant',
      ],
    ],
    card,
    "needs the grants",
  ],
  "read-risk": [
    [
      [
        VALIDATE,
        'action.risk !== "read" ||\n      action.effects.length ||\n      action.calls.length ||\n      action.record',
        "action.effects.length ||\n      action.calls.length ||\n      action.record",
      ],
    ],
    card,
    NOTHING,
  ],
  "no-effects": [
    [
      [
        VALIDATE,
        "action.effects.length ||\n      action.calls.length ||\n      action.record",
        "action.calls.length ||\n      action.record",
      ],
    ],
    card,
    NOTHING,
  ],
  "one-record": [
    [[VALIDATE, "`${kind.resource}/${kind.key}`", "kind.id"]],
    card,
    "refuses two kinds",
  ],
  "signed-only": [
    [[PLUGINS, 'if (manifest.imports) return answer("imports_unsigned");', ""]],
    db,
    "is not there for a disabled plugin",
  ],
  "exact-number": [
    [[CHECK, "if (inexact !== undefined) return { inexact };", ""]],
    check,
    "saves every number that it accepts",
  ],
  "whole-answer": [
    [[CHECK, "if (!object(raw) || Object.keys(raw).length !== 3)", "if (!object(raw))"]],
    check,
    DROPPED,
  ],
  "closed-entry": [
    [[CHECK, 'key === "field" || key === "line" || (refused && key === "code")', "key"]],
    check,
    DROPPED,
  ],
  "declared-field": [[[CHECK, "known(kind.fields, entry.field)", "true"]], check, DROPPED],
  "declared-code": [[[CHECK, "known(kind.refusals, entry.code)", "true"]], check, DROPPED],
  "real-line": [[[CHECK, "(entry.line as number) <= lines", "true"]], check, DROPPED],
  "200-findings": [[[CHECK, "entries.length > MAX_FINDINGS ||", ""]], check, DROPPED],
  "owner-first": [
    [[IMPORT, "if (!(await mayImportSettings(business, companyId, actor))) return null;", ""]],
    db,
    OWNER,
  ],
  "owner-with-second-factor": [
    [
      [
        IMPORT,
        "return rows[0]?.owner === true ? await work(client) : null;",
        "return await work(client);",
      ],
      [IMPORT, '"select weft.require_erasure_owner() as owner"', '"select true as owner"'],
    ],
    db,
    OWNER,
  ],
  "owner-in-lock": [
    [[SQL, "  perform weft.import_require_owner();\n  perform from", "  perform from"]],
    db,
    OWNER,
  ],
  "session-in-lock": [
    [
      [
        SQL,
        "  perform weft.require_open_session();\n  perform weft.import_require_owner();\n  perform from",
        "  perform weft.import_require_owner();\n  perform from",
      ],
    ],
    db,
    PROVED,
  ],
  "session-in-list": [
    [[SQL, "  perform weft.require_open_session();\n  viewer:=", "  viewer:="]],
    db,
    PROVED,
  ],
  "plugin-in-list": [
    [
      [
        SQL,
        "\n    and p.state='enabled' for share;\n  if not found then\n    raise",
        ";\n  if not found then\n    raise",
      ],
    ],
    db,
    PROVED,
  ],
  "proof-before-the-check": [
    [[RUNNER, "await (handOver ? handOver(give) : give());", "give();"]],
    db,
    "does not give the file to the check",
  ],
  "proof-before-the-answer": [
    [[IMPORT, "return await whileProved(db, prepared, () => answer);", "return answer;"]],
    db,
    "gives only the closed answer",
  ],
  "file-size": [
    [[IMPORT, "if (request.file.byteLength > kind.maxBytes)", "if (false)"]],
    db,
    "refuses a file that is too large",
  ],
  "older-version": [
    [[IMPORT, 'if (version < last) throw new ImportEnded("version_older");', ""]],
    db,
    "refuses the same version",
  ],
  "same-version": [
    [[IMPORT, 'if (version === last) throw new ImportEnded("version_conflict");', ""]],
    db,
    "refuses the same version",
  ],
  "refused-whole": [
    [[IMPORT, "if (findings.refused.length)", "if (false)"]],
    db,
    "refuses a file whole",
  ],
  "exam-digest": [[[IMPORT, "if (request.digest === answer.digest)", "if (true)"]], db, AGAIN],
  "digest-of-file": [[[IMPORT, "      sha256(request.file),\n", ""]], db, AGAIN],
  "digest-of-record": [
    [[IMPORT, "current ? [current.version, sha256(JSON.stringify(current.value))] : null", "null"]],
    db,
    AGAIN,
  ],
  "digest-of-plugin": [[[IMPORT, "      packageDigest,\n      revision,\n", ""]], db, AGAIN],
  "plugin-at-write": [
    [[IMPORT, 'if (rows[0]?.live !== true) throw new ImportEnded("exam_again");', ""]],
    db,
    LATE,
  ],
  "revision-at-write": [[[SQL, " and p.context_revision=p_revision", ""]], db, LATE],
  "record-at-write": [
    [[IMPORT, "if (!isDeepStrictEqual(now, current)) {", "if (false) {"]],
    db,
    "says already imported",
  ],
  "confirmations-in-a-row": [
    [
      [
        SQL,
        "  perform weft.lock_team(tenant);\n  perform weft.require_open_session();\n",
        "  perform weft.require_open_session();\n",
      ],
    ],
    db,
    "makes the second confirmation wait",
  ],
  "fact-of-the-record": [
    [[SQL, " and d.value->'version'=to_jsonb(p_version)", ""]],
    db,
    "records no import that the record does not hold",
  ],
  "versions-in-a-fixed-type": [
    [[VALIDATE, "(schema.immutable === true) !== (versions !== undefined) ||\n", ""]],
    card,
    "keeps versions only in a fixed type",
  ],
  "versions-alone-in-a-type": [
    [[VALIDATE, "kind.versions ? kind.resource : ", ""]],
    card,
    "keeps versions only in a fixed type",
  ],
  "versions-fit": [
    [[VALIDATE, "(versions.downFrom ?? 1) > 10 ** versions.digits", "false"]],
    card,
    "gives every version a key that fits",
  ],
  "versions-key-length": [
    [[VALIDATE, "key.length + versions.digits > MAX_RECORD_KEY ||", ""]],
    card,
    "gives every version a key that fits",
  ],
  "owner-in-version": [
    [[SQL, "  perform weft.import_require_owner();\n  select *", "  select *"]],
    db,
    OWNER,
  ],
  "session-in-version": [
    [
      [
        SQL,
        "  perform weft.require_open_session();\n  perform weft.import_require_owner();\n  select *",
        "  perform weft.import_require_owner();\n  select *",
      ],
    ],
    db,
    PROVED,
  ],
  "plugin-in-version": [
    [
      [
        SQL,
        "\n    and p.state='enabled' for share;\n  select k into",
        " for share;\n  select k into",
      ],
    ],
    db,
    "finds nothing for a plugin that is off",
  ],
  "highest-version": [
    [[SQL, "order by v.number desc,d.record_key", "order by d.record_key"]],
    db,
    KEEPS,
  ],
  "version-in-the-value": [
    [[SQL, "then (d.value->>'version')::numeric end", "then null end"]],
    db,
    OLDER,
  ],
  "version-in-the-key": [
    [[SQL, "t.tail::numeric,t.tail::numeric) end", "t.tail::numeric,null) end"]],
    db,
    OLDER,
  ],
  "version-found-in-the-key": [
    [[IMPORT, "current?.last ?? importVersion", "importVersion"]],
    db,
    OLDER,
  ],
  "version-has-room": [
    [[IMPORT, 'if (answer.key === null) throw new ImportEnded("version_too_high");', ""]],
    db,
    "refuses a number that its keys cannot hold",
  ],
  "never-replaced": [[[IMPORT, "kind.versions ? undefined : current;", "current;"]], db, KEEPS],
  "fact-of-its-own-key": [
    [
      [
        SQL,
        "case when k ? 'versions' then weft.import_version_key(k,p_version) else k->>'key' end",
        "d.record_key",
      ],
    ],
    db,
    "records only a version that is under its own key",
  ],
  "last-50": [[[SQL, "limit 50", "limit 51"]], db, "lists the last 50"],
  "no-text-in-log": [
    [[IMPORT, "openReason(error)", "error"]],
    db,
    "keeps the values of the file out",
  ],
  "route-owner-before-body": [
    [
      [
        ROUTE,
        "if (!(await mayImportSettings(business, companyId, person))) return forbidden();",
        "",
      ],
    ],
    route,
    "refuses anybody but the owner",
  ],
  "route-same-site": [
    [[ROUTE, "if (!sameOrigin(request.headers, authSettings().baseURL)) return forbidden();", ""]],
    route,
    "refuses anybody but the owner",
  ],
  "route-size": [
    [[ROUTE, "readBoundedBody(request, MAX_BODY_BYTES)", "readBoundedBody(request, 1e9)"]],
    route,
    "stops reading a body",
  ],
  "page-lost-answer": [
    [[FORM, "if (response.status >= 500 && digest !== undefined)", "if (false)"]],
    form,
    "keeps the explanation after a lost answer",
  ],
  "page-focus": [
    [[FORM, "if (explained) explanation.current?.focus();", ""]],
    form,
    "examines, explains with the focus",
  ],
  "job-unstarted": [
    [[IMPORT, ' || outcome === "not_started"', ""]],
    db,
    "when the job ends before the check starts",
  ],
  "launcher-unstarted": [
    [[IMPORT, ' || error.code === "not_started"', ""]],
    db,
    "when the launcher is too slow to take the job",
  ],
  "page-focus-stays": [
    [[FORM, "if (digest !== undefined) heading.current?.focus();", ""]],
    form,
    "examines, explains with the focus",
  ],
  "page-one-at-a-time": [
    [[FORM, "if (!file || !kind || busy) return;", "if (!file || !kind) return;"]],
    form,
    "examines, explains with the focus",
  ],
});
