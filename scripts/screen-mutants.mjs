#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Takes away one guard of the plugin screens at a time and checks that a test notices
// (wiki/plugin-screen-guards.md). Each row changes files of this checkout and puts them back, so
// run it where nobody else works. It needs DATABASE_URL and the three browsers.
//
//   node scripts/screen-mutants.mjs [row...]
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const FRAME = "apps/web/lib/plugin-screen/frame.ts";
const PRICES = "apps/web/app/vendite/price-lists/";
const CATALOG = "packages/core/src/catalog-actions.ts";
const DOCUMENT = "apps/web/app/plugins/[pluginId]/screens/[screen]/route.ts";
const CORE = "packages/core/src/";
const PERSON = "packages/core/migrations/0135_interactive_person.sql";
const GUIDE = "docs/site/content/docs/developers/plugins.mdx";
const CARD = "packages/plugin-manifest/src/";

/** Where the tests of a row are: the package, its class and its file. */
const web = ["apps/web", "engines", "test/screens/plugin-screen.engines.test.ts"];
const route = ["apps/web", "db", "test/db/published-plugins.db.test.ts"];
const prices = ["apps/web", "db", "test/db/price-lists.db.test.ts"];
const exam = ["packages/core", "unit", "test/price-exam.test.ts"];
const checked = ["packages/core", "db", "test/db/checked-lines.db.test.ts"];
const db = ["packages/core", "db", "test/db/plugin-interactive.db.test.ts"];
const card = ["packages/plugin-manifest", "unit", "src/screens.test.ts"];
const inEngine = (engine, title) => `frame of a screen in ${engine}\\W+${title}`;

const NO_WEBRTC_GUARD = [
  [FRAME, "for (const name of names) Object.defineProperty(window, name, gone);", ""],
  [
    FRAME,
    "if (![...names].every((name) => isGone(window, name) && window[name] === undefined)) return;",
    "",
  ],
  [
    FRAME,
    "if (Object.getOwnPropertyNames(window).some((name) => network.test(name) && window[name] !== undefined)) return;",
    "",
  ],
];
const NO_HISTORY_GUARD = [
  [FRAME, "for (const name of steps) Object.defineProperty(History.prototype, name, gone);", ""],
  [
    FRAME,
    "if (!steps.every((name) => isGone(History.prototype, name) && history[name] === undefined)) return;",
    "",
  ],
];
const NO_PROOF = [FRAME, 'if(typeof weft!=="object"', 'if(false&&typeof weft!=="object"'];
const NO_PROOF_REST = [
  FRAME,
  '||typeof RTCPeerConnection!=="undefined"||typeof WebTransport!=="undefined"||typeof navigation!=="undefined"||typeof history.back!=="undefined"||typeof history.pushState!=="undefined"',
  "",
];

const NO_LINKS_CHECK = [
  FRAME,
  "if (!links.every(([owner, ...taken]) => taken.every((name) => isGone(owner, name)))) return;",
  "",
];
const NO_NEW_LINKS_CHECK = [
  FRAME,
  'if (links.some(([owner]) => owner !== window && Object.getOwnPropertyNames(owner).some((name) => name.includes("HTML") && !isGone(owner, name)))) return;',
  "",
];

/** Each row: the edits [file, from, to], where its tests are, and the title that must fail. */
const rows = {
  "frame-policy": [
    [
      [FRAME, "sandbox allow-scripts; default-src 'none';", "sandbox allow-scripts;"],
      [FRAME, "img-src data:; font-src data:; connect-src 'none';", ""],
    ],
    web,
    inEngine("chromium", "sends no request"),
  ],
  "second-policy": [
    [[FRAME, `headers.append("Content-Security-Policy", "script-src 'unsafe-inline'");`, ""]],
    web,
    inEngine("firefox", "sends no request"),
  ],
  sandbox: [
    [[FRAME, "sandbox allow-scripts;", "sandbox allow-scripts allow-popups allow-top-navigation;"]],
    web,
    inEngine("chromium", "takes neither"),
  ],
  "own-origin": [
    [[FRAME, "sandbox allow-scripts;", "sandbox allow-scripts allow-same-origin;"]],
    web,
    inEngine("chromium", "tells the frame nothing"),
  ],
  "guard-webrtc": [
    [...NO_WEBRTC_GUARD, NO_PROOF_REST],
    web,
    inEngine("webkit", "runs the guard first"),
  ],
  "guard-history": [
    [...NO_HISTORY_GUARD, NO_PROOF_REST],
    web,
    inEngine("firefox", "leaves the history"),
  ],
  "guard-locked": [
    [
      [
        FRAME,
        "const gone = { value: undefined, writable: false, enumerable: false, configurable: false };",
        "const gone = { value: undefined, writable: true, enumerable: false, configurable: true };",
      ],
      [FRAME, "!found.get && !found.writable && !found.configurable", "!found.get"],
    ],
    web,
    inEngine("chromium", "runs the guard first"),
  ],
  "guard-checks-itself": [
    [
      [FRAME, "!found.get && !found.writable && !found.configurable", "!found.get"],
      [FRAME, "|| own.writable || own.configurable) return;", ") return;"],
    ],
    web,
    inEngine("chromium", "runs no line of the publisher"),
  ],
  "proof-finished": [[NO_PROOF], web, inEngine("chromium", "runs no line of the publisher")],
  "proof-here": [[NO_PROOF_REST], web, inEngine("firefox", "runs no line of the publisher")],
  "guard-links": [
    [
      [FRAME, "for (const name of new Set(taken)) Object.defineProperty(owner, name, gone);", ""],
      NO_LINKS_CHECK,
      NO_NEW_LINKS_CHECK,
    ],
    web,
    inEngine("webkit", "prepares no connection"),
  ],
  "guard-attribute": [
    [[FRAME, 'if (known !== "rel" && known !== "srcdoc") apply', "apply"]],
    web,
    inEngine("webkit", "prepares no connection"),
  ],
  "guard-new-names": [
    [
      [
        FRAME,
        'if (owner !== window) taken.push(...Object.getOwnPropertyNames(owner).filter((name) => name.includes("HTML")));',
        "",
      ],
      NO_NEW_LINKS_CHECK,
    ],
    web,
    inEngine("webkit", "prepares no connection"),
  ],
  "guard-nested": [
    [[FRAME, '  [HTMLIFrameElement.prototype, "srcdoc"],', ""]],
    web,
    inEngine("firefox", "runs the guard first"),
  ],
  "call-unsendable": [
    [
      [
        FRAME,
        "try { text = JSON.stringify({ ...message, id }); } catch {}",
        "text = JSON.stringify({ ...message, id });",
      ],
    ],
    web,
    inEngine("chromium", "ends every call"),
  ],
  "call-time": [
    [[FRAME, 'setTimeout(settle, ${ANSWER_WITHIN_MS}, id, { status: "lost" });', ""]],
    web,
    inEngine("chromium", "ends every call"),
  ],
  "guide-example": [
    [
      [
        GUIDE,
        "weft.opened.then(async ({ locale, colorScheme }) => {",
        "weft.opened.then(({ locale, colorScheme }) => {",
      ],
    ],
    web,
    inEngine("chromium", "runs the example of the guide"),
  ],
  "call-late": [
    [[FRAME, "  early.delete(id);\n", ""]],
    web,
    inEngine("chromium", "sends nothing of a call"),
  ],
  "call-end": [
    [[FRAME, "    finish();\n", ""]],
    web,
    inEngine("chromium", "sends nothing of a call"),
  ],
  "screen-person": [
    [
      [
        CORE + "plugin-screen.ts",
        'if (startable.length === 0) return { status: "permission_lost" };',
        "",
      ],
    ],
    route,
    "gives a screen only to a person",
  ],
  "screen-branch": [
    [[PERSON, "cardinality(weft.person_sites(p_person))>0\n    and ", ""]],
    db,
    "gives them exactly to the people",
  ],
  "screen-right": [
    [[PERSON, "b.resource='contact' and b.operation='read' and ", ""]],
    db,
    "gives them exactly to the people",
  ],
  "screen-review": [
    [[PERSON, "not weft.interactive_open() or ", ""]],
    db,
    "gives them only to a person",
  ],
  "one-rule": [
    [[PERSON, "(p_action=any(weft.interactive_person(p_plugin))) is not true", "p_action is null"]],
    db,
    "gives them only to a person",
  ],
  "rights-unchanged": [
    [[PERSON, "where b.resource='contact'", "where b.scope='all' and b.resource='contact'"]],
    db,
    "leaves the rights of every plugin context",
  ],
  "one-answer": [
    [
      [
        DOCUMENT,
        ": nothing();\n  } catch",
        ": new Response(null, { status: 409, headers: SCREEN_HEADERS });\n  } catch",
      ],
    ],
    route,
    "gives a screen only to a person",
  ],
  "owner-reason": [
    [[CORE + "plugin-screen.ts", 'if (status !== "unavailable") continue;', "continue;"]],
    route,
    "gives a screen only to a person",
  ],
  "only-weft-frame": [
    [[DOCUMENT, 'request.headers.get("sec-fetch-dest") !== "iframe" ||', ""]],
    web,
    inEngine("chromium", "gives the document"),
  ],
  "only-weft-page": [
    [
      [DOCUMENT, 'request.headers.get("sec-fetch-site") !== "same-origin"', "false"],
      [FRAME, "; frame-ancestors ${origin}", ""],
    ],
    web,
    inEngine("chromium", "gives the document"),
  ],
  "served-package": [
    [
      [
        CORE + "plugin-screen.ts",
        "if (packageDigest !== undefined && packageDigest !== pkg.packageDigest)",
        "if (false)",
      ],
    ],
    db,
    "screens of a signed package",
  ],
  "stored-digest": [
    [
      [
        CORE + "plugin-runner/artefact-store.ts",
        "if (bytes.length === 0 || sha256(bytes) !== digest) {",
        "if (bytes.length === 0) {",
      ],
    ],
    db,
    "screens of a signed package",
  ],
  "restored-files": [
    [[CORE + "plugins.ts", 'if (screens !== "ok") return answer("integrity_mismatch");', ""]],
    db,
    "screens of a signed package",
  ],
  "enabled-files": [
    [[CORE + "plugins.ts", 'if (screens === "mismatch")', "if (false)"]],
    db,
    "screens of a signed package",
  ],
  "unsigned-screens": [
    [[CORE + "plugins.ts", 'if (manifest.screens) return answer("screens_unsigned");', ""]],
    db,
    "screens of a signed package",
  ],
  "absent-file": [
    [
      [
        CORE + "plugin-integrity/private.ts",
        'if (!Object.hasOwn(computedDigests, file))\n        return { ok: false, answer: "private_package_invalid" };',
        "if (!Object.hasOwn(computedDigests, file)) continue;",
      ],
    ],
    db,
    "screens of a signed package",
  ],
  "text-of-a-file": [
    [
      [
        CORE + "plugin-integrity/private.ts",
        'if (!screenText(kind, bytes)) return { ok: false, answer: "private_package_invalid" };',
        "",
      ],
    ],
    db,
    "screens of a signed package",
  ],

  // Each change of a price without the question whether it is still the one that the person saw.
  "price-amount": [
    [
      [
        CATALOG,
        'if (await requireSeen(data, call, next)) return UNCHANGED;\n    const written = await data.run<{ previous: string[] | null }>("set_price"',
        'const written = await data.run<{ previous: string[] | null }>("set_price"',
      ],
    ],
    checked,
    "changes a price only while",
  ],
  "price-restore": [
    [
      [
        CATALOG,
        "if (seen === undefined) throw",
        "if (seen?.withdrawn) return;\n  if (seen === undefined) throw",
      ],
    ],
    checked,
    "changes a price only while",
  ],
  "price-withdraw": [
    [
      [
        CATALOG,
        'if (await requireSeen(data, call, next)) return UNCHANGED;\n    const written = await data.run<{ previous: string[] | null }>("withdraw_price"',
        'const written = await data.run<{ previous: string[] | null }>("withdraw_price"',
      ],
    ],
    checked,
    "changes a price only while",
  ],
  "price-link": [
    [
      [
        CATALOG,
        'await requireSeen(data, call);\n    const written = await data.run<{ previous: string[] | null }>("link_price"',
        'const written = await data.run<{ previous: string[] | null }>("link_price"',
      ],
    ],
    checked,
    "changes a price only while",
  ],
  "price-state": [
    [[PRICES + "actions.ts", '{ ...asked.seen, withdrawn: asked.do === "restore" }', "asked.seen"]],
    prices,
    "changes a price from the amount",
  ],
  "price-same": [
    [[PRICES + "actions.ts", 'saved ? DONE[asked.do] : "price_same"', "DONE[asked.do]"]],
    prices,
    "changes a price from the amount",
  ],
  "price-controls": [
    [[PRICES + "page.tsx", "withdraw={writable && controls.withdrawPrice}", "withdraw={writable}"]],
    prices,
    "shows each price with its article",
  ],
  "price-once": [
    [[PRICES + "table.tsx", "withdraw && !row.linked && kinds.length > 0", "withdraw"]],
    prices,
    "shows each price with its article",
  ],
  // The import of a file of prices, from the request to the exam of one row.
  "import-origin": [
    [
      [
        PRICES + "import/route.ts",
        "if (!sameOrigin(request.headers, authSettings().baseURL)) return forbidden();",
        "",
      ],
    ],
    prices,
    "reads no file without the right",
  ],
  "import-unread": [
    [[PRICES + "import/route.ts", 'if (gate !== "open") return reply({ status: gate });', ""]],
    prices,
    "reads no file without the right",
  ],
  "import-body": [
    [
      [
        PRICES + "import/route.ts",
        "readBoundedBody(request, MAX_BODY_BYTES)",
        "readBoundedBody(request, Number.MAX_SAFE_INTEGER)",
      ],
    ],
    prices,
    "reads no file without the right",
  ],
  "import-right": [
    [
      [
        CORE + "price-import.ts",
        'if (!rows[0]?.may) throw new PriceImportDeniedError("the person may not import prices");',
        "if (!rows[0]) throw new Error();",
      ],
    ],
    prices,
    "reads no file without the right",
  ],
  "import-sales": [
    [
      [
        CORE + "price-import.ts",
        'if (!on || !(await salesBarrierReady())) return "catalog_off";',
        "",
      ],
    ],
    prices,
    "reads no file without the right",
  ],
  "import-regime": [
    [
      [
        CORE + "price-import.ts",
        'if (regime === "ready") return "open";',
        'if (regime) return "open";',
      ],
    ],
    prices,
    "reads no file without the right",
  ],
  "import-digest": [
    [
      [
        CORE + "price-import.ts",
        'if (digest !== exam.digest) return { status: "exam_again" };',
        "",
      ],
    ],
    prices,
    "imports once for two confirmations",
  ],
  "import-lock": [
    [[CATALOG, 'await data.run("import_seen", [null, null, null, null]);', ""]],
    prices,
    "imports once for two confirmations",
  ],
  "import-again": [
    [
      [
        CATALOG,
        'if (now.digest !== exam.digest) throw new PriceImportChangedError("the exam is old");',
        "",
      ],
    ],
    prices,
    "imports once for two confirmations",
  ],
  "import-trace": [
    [[CATALOG, "if (now.imported) {", "if (now.imported && !call) {"]],
    prices,
    "imports once for two confirmations",
  ],
  "import-barrier": [
    [[CATALOG, "if (!place) await requireSalesBarrier();", ""]],
    prices,
    "explains a file of prices",
  ],
  "import-waited": [
    [
      [
        CATALOG,
        'await data.run("import_seen", [null, null, null, null]);\n        await requireSalesBarrier();',
        'await data.run("import_seen", [null, null, null, null]);',
      ],
    ],
    prices,
    "explains a file of prices",
  ],
  "import-kept": [
    [[CATALOG, "if (last && follow.length === 0) await requireSalesBarrier();", ""]],
    prices,
    "explains a file of prices",
  ],
  "import-read": [
    [
      [
        CORE + "price-exam.ts",
        "select link, case when may then",
        "select link, case when true then",
      ],
    ],
    prices,
    "answers 403 without a word",
  ],
  "import-proof": [
    [
      [
        CORE + "price-import.ts",
        'if (answer.status !== "imported") await prove(pool, companyId, actor);',
        "",
      ],
    ],
    prices,
    "answers 403 without a word",
  ],
  "import-session": [
    [[CORE + "price-import.ts", "if (refusal instanceof CatalogDeniedError) return null;", ""]],
    prices,
    "answers 403 without a word",
  ],
  "import-viewer": [
    [[CORE + "price-import.ts", "if (cause instanceof ViewerMismatchError) return null;", ""]],
    prices,
    "answers 403 without a word",
  ],
  "import-busy": [
    [[CORE + "price-import.ts", 'code === "57014" ||', ""]],
    prices,
    "says that the server is busy",
  ],
  "import-pool": [
    [[CORE + "price-import.ts", 'message === "timeout exceeded when trying to connect"', "false"]],
    prices,
    "says that the server is busy",
  ],
  "import-number": [
    [[CORE + "price-exam.ts", "if (inexact !== undefined) return { inexact };", ""]],
    exam,
    "takes a number only",
  ],
  "import-unseen": [
    [[CORE + "price-exam.ts", 'if (UNSEEN.test(product)) return ["product", "invisible"];', ""]],
    exam,
    "refuses a name with a character",
  ],
  "import-whole": [
    [
      [
        CORE + "price-import.ts",
        'if (findings.refused.length) return { status: "refused", rows, findings };',
        "",
      ],
    ],
    prices,
    "refuses the whole file",
  ],
  "import-amount": [
    [
      [
        CORE + "price-exam.ts",
        'if (price && price.amount_minor !== cents) return ["price", "amount"];',
        "",
      ],
    ],
    exam,
    "refuses each wrong row",
  ],
  "import-withdrawn": [
    [
      [
        CORE + "price-exam.ts",
        'if (price?.withdrawn) return ["article", "article_withdrawn"];',
        "",
      ],
    ],
    exam,
    "refuses each wrong row",
  ],
  "import-article": [
    [[CORE + "price-exam.ts", 'if (problem) return ["article", problem];', ""]],
    exam,
    "refuses each wrong row",
  ],
  "import-link": [
    [[CORE + "price-exam.ts", 'if (!mayLink) return ["article", "article_right"];', ""]],
    exam,
    "refuses each wrong row",
  ],
  "import-closed": [
    [[CORE + "price-exam.ts", "Object.keys(value).every((key) => keys.includes(key))", "true"]],
    exam,
    "takes only one closed object",
  ],
  "import-rows": [
    [
      [
        CORE + "price-exam.ts",
        'if (file.rows.length > MAX_PRICE_FILE_ROWS) return "too_many_rows";',
        "",
      ],
    ],
    exam,
    "takes only one closed object",
  ],
  "import-bytes": [
    [
      [
        CORE + "price-exam.ts",
        'if (bytes.byteLength > MAX_PRICE_FILE_BYTES) return "file_too_large";',
        "",
      ],
    ],
    exam,
    "takes only one closed object",
  ],
  "card-operation": [
    [
      [
        CARD + "validate.ts",
        "(action) => action.interactive && `${action.id}@${action.version}` === reference",
        "(action) => `${action.id}@${action.version}` === reference",
      ],
    ],
    card,
    "screens",
  ],
  "card-tab": [
    [
      [
        CARD + "validate.ts",
        'if (!manifest.ui.some((view) => view.slot === "contact.detail.tab" && view.content))',
        "if (false)",
      ],
    ],
    card,
    "screens",
  ],
  "card-twice": [
    [
      [
        CARD + "validate.ts",
        'repeated(manifest.screens ?? [], (screen) => screen.id, "manifest.screens") ??',
        "",
      ],
    ],
    card,
    "screens",
  ],
  "closing-tag": [
    [
      [
        CARD + "screens.ts",
        'kind === "script" ? /<\\/script|<!--/i.test(text) : /<\\/style/i.test(text)',
        "false",
      ],
    ],
    card,
    "screens",
  ],
};

const wanted = process.argv.slice(2);
for (const key of wanted) if (!Object.hasOwn(rows, key)) throw new Error(`Unknown row ${key}`);
const run = ([folder, testClass, file], title) => {
  const { stdout, stderr } = spawnSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "--config",
      `${root}scripts/vitest.config.mjs`,
      "--root",
      ".",
      file,
      "-t",
      title,
    ],
    { cwd: root + folder, encoding: "utf8", env: { ...process.env, WEFT_TEST_CLASS: testClass } },
  );
  const output = stdout + stderr;
  if (/Failed Suites|Transform failed/.test(output)) return { output };
  return {
    output,
    failed: /Tests\s+\d+ failed/.test(output),
    passed: /Tests\s+\d+ passed/.test(output),
  };
};
/** The tests of a row must pass while its guard is there: a failure says something only then. */
const sound = new Map();
let failed = 0;
for (const key of wanted.length ? wanted : Object.keys(rows)) {
  const [edits, where, title] = rows[key];
  const tests = `${where.join(" ")} ${title}`;
  if (!sound.has(tests)) sound.set(tests, run(where, title).passed === true);
  if (!sound.get(tests)) {
    failed = 1;
    console.log(`BROKEN ${key}: its tests do not pass without the change`);
    continue;
  }
  const names = edits.map(([name]) => name);
  // The list of migrations holds the digest of each one, so it follows a changed one.
  const list = names.some((name) => name.endsWith(".sql")) ? [`${CORE}manifest.ts`] : [];
  const before = new Map(
    [...names, ...list].map((name) => [name, readFileSync(root + name, "utf8")]),
  );
  const after = new Map(before);
  for (const [name, from, to] of edits) {
    const parts = after.get(name).split(from);
    if (parts.length !== 2) throw new Error(`${key}: ${parts.length - 1} places for: ${from}`);
    after.set(name, parts.join(to));
  }
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  for (const manifest of list)
    for (const name of new Set(names))
      after.set(
        manifest,
        after.get(manifest).replace(digest(before.get(name)), digest(after.get(name))),
      );
  const restore = () => before.forEach((text, name) => void writeFileSync(root + name, text));
  const stop = () => {
    restore();
    process.exit(130);
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  let result;
  try {
    after.forEach((text, name) => void writeFileSync(root + name, text));
    result = run(where, title);
  } finally {
    restore();
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
  const { output } = result;
  if (result.failed) {
    console.log(`caught ${key}: ${/Error: ([^\n]{0,140})/.exec(output)?.[1]}`);
    continue;
  }
  failed = 1;
  console.log(result.passed ? `SURVIVED ${key}` : `BROKEN ${key}\n${output.slice(-1500)}`);
}
process.exit(failed);
