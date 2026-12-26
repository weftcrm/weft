#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Takes away one guard of the plugin screens at a time and checks that a test notices
// (wiki/plugin-screen-guards.md). Each row changes files of this checkout and puts them back, so
// run it where nobody else works. It needs DATABASE_URL and the three browsers.
//
//   node scripts/screen-mutants.mjs [row...]
import { runMutants } from "./run-mutants.mjs";

const FRAME = "apps/web/lib/plugin-screen/frame.ts";
const PAGE = "apps/web/lib/plugin-screen/page.ts";
const KEYED = "apps/web/lib/plugin-screen/keyed.ts";
const SCRIPT = "apps/web/lib/plugin-screen/page-script.ts";
const HOST = "apps/web/app/contacts/[id]/screens/[pluginId]/[screen]/route.ts";
const QUESTION = "apps/web/lib/plugin-screen/question.ts";
const CHECK = "apps/web/app/contacts/[id]/screens/[pluginId]/[screen]/check/route.ts";
const CONSENT = "apps/web/app/contacts/[id]/screens/[pluginId]/[screen]/consent/route.ts";
const LIST = "apps/web/app/contacts/[id]/screens/[pluginId]/[screen]/second/route.ts";
const TABS = "apps/web/app/contacts/[id]/plugin-tabs/route.ts";
const PRICES = "apps/web/app/vendite/price-lists/";
const CATALOG = "packages/core/src/catalog-actions.ts";
const PROPOSE = "apps/web/app/contacts/[id]/screens/[pluginId]/[screen]/propose/route.ts";
const QUOTE = "apps/web/app/vendite/quotes/new/";
const DOCUMENT = "apps/web/app/plugins/[pluginId]/screens/[screen]/route.ts";
const WINDOW = "apps/web/lib/plugin-screen/scene-script.ts";
const SUITS = "apps/web/lib/plugin-screen/suits.ts";
const DRESS = "apps/web/lib/plugin-screen/dress.ts";
const FONT = "apps/web/app/appearance/font/route.ts";
const PAPER = "apps/web/lib/personal-document/page.ts";
const CORE = "packages/core/src/";
const FRAGMENT = "apps/web/lib/clear-fragment.ts";
const QUOTE_ACTIONS = "apps/web/app/vendite/quotes/actions.ts";
const QUOTE_VIEW = "apps/web/app/vendite/quotes/view.tsx";
const QUOTES = CORE + "quotes.ts";
const PERSON = "packages/core/migrations/0135_interactive_person.sql";
const GUIDE = "docs/site/content/docs/developers/plugins.mdx";
const CARD = "packages/plugin-manifest/src/";

/** Where the tests of a row are: the package, its class and its file. */
const web = ["apps/web", "engines", "test/screens/plugin-screen.engines.test.ts"];
const route = ["apps/web", "db", "test/db/published-plugins.db.test.ts"];
const prices = ["apps/web", "db", "test/db/price-lists.db.test.ts"];
const exam = ["packages/core", "unit", "test/price-exam.test.ts"];
const UNSEEN = CORE + "unseen.ts";
const seen = ["packages/core", "unit", "test/unseen.test.ts"];
const typed = ["apps/web", "unit", "test/unseen-forms.test.ts"];
const linePrice = ["apps/web", "unit", "test/line-price.test.tsx"];
const discounts = ["apps/web", "unit", "test/quote-discounts.test.tsx"];
const fragment = ["apps/web", "unit", "test/clear-fragment.test.ts"];
const checked = ["packages/core", "db", "test/db/checked-lines.db.test.ts"];
const db = ["packages/core", "db", "test/db/plugin-interactive.db.test.ts"];
const offer = ["apps/web", "db", "test/db/quote-proposal.db.test.ts"];
const lines = ["packages/core", "db", "test/db/checked-lines.db.test.ts"];
const card = ["packages/plugin-manifest", "unit", "src/screens.test.ts"];
const style = ["packages/plugin-manifest", "unit", "src/documents.test.ts"];
const paper = ["apps/web", "engines", "test/screens/personal-document.engines.test.ts"];
const fonts = ["apps/web", "db", "test/db/appearance.db.test.tsx"];
const form = ["apps/web", "unit", "test/scene-form.test.ts"];
const second = (title) => `second window in chromium\\W+${title}`;
const asks = (title) => `consent question in chromium\\W+${title}`;
const looks = (engine, title) => `look of a screen in ${engine}\\W+${title}`;
const onPaper = (engine, title) => `document page in ${engine}\\W+${title}`;
const inEngine = (engine, title) => `plugin screen in ${engine}\\W+${title}`;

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
  "frame-address": [
    [[PAGE, `frame-src \${parts.frame ?? "'none'"}`, "frame-src *"]],
    web,
    inEngine("webkit", "takes neither"),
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
    inEngine("chromium", "does not open when the guard"),
  ],
  "proof-finished": [[NO_PROOF], web, inEngine("chromium", "does not open when the guard")],
  "proof-here": [[NO_PROOF_REST], web, inEngine("firefox", "does not open when the guard")],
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
        "try {\n    const written = JSON.stringify({ ...message, id });\n    if (fits(JSON.parse(written))) text = written;\n  } catch {}",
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
        "weft.opened.then(async ({ locale, colorScheme, view }) => {",
        "weft.opened.then(({ locale, colorScheme, view }) => {",
      ],
    ],
    web,
    inEngine("chromium", "runs the examples of the guide"),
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
  "cover-until-ready": [
    [[SCRIPT, 'frame.style.visibility = "hidden";\n  frame.onload', "frame.onload"]],
    web,
    inEngine("chromium", "does not open when the guard"),
  ],
  "close-without-ready": [
    [[SCRIPT, 'end("failed");\n    return;', "return;\n    return;"]],
    web,
    inEngine("chromium", "does not open when the guard"),
  ],
  "one-document": [
    [[SCRIPT, 'if (loadedAt) return end("failed");', "if (loadedAt) return;"]],
    web,
    inEngine("chromium", "closes a screen that is silent"),
  ],
  "message-budget": [
    [[SCRIPT, "messages.length > 60", "messages.length > 61"]],
    web,
    inEngine("chromium", "takes sixty"),
  ],
  "message-form": [
    [[SCRIPT, "if (Object.keys(message).length !== fields.length + 1) return;", ""]],
    web,
    inEngine("chromium", "closes for every"),
  ],
  "silent-frame": [
    [[SCRIPT, 'if (++silent > 10) return end("stuck");', ""]],
    web,
    inEngine("chromium", "closes a screen that is silent"),
  ],
  interrupted: [
    [[SCRIPT, 'else if (marked()) end("interrupted");', ""]],
    web,
    inEngine("chromium", "does not open by itself"),
  ],
  "own-operations": [
    [
      [
        SCRIPT,
        'if (!Object.hasOwn(config.operations, operation)) return answer({ status: "invalid" });',
        "",
      ],
      [SCRIPT, "config.operations[operation].writes", "config.operations[operation]?.writes"],
    ],
    web,
    inEngine("chromium", "adds the contact"),
  ],
  "contact-of-the-page": [
    [
      [
        SCRIPT,
        'contactId: person === "second" ? second : config.contactId,',
        "contactId: input.contactId,",
      ],
    ],
    web,
    inEngine("chromium", "adds the contact"),
  ],
  "same-key": [
    [
      [
        SCRIPT,
        "ask(url, text, Math.min",
        "ask(url, JSON.stringify({ ...JSON.parse(text), key: crypto.randomUUID() }), Math.min",
      ],
    ],
    web,
    inEngine("chromium", "keeps the screen open through"),
  ],
  "one-call": [
    [[SCRIPT, 'if (calling) return { status: "busy" };', ""]],
    web,
    inEngine("chromium", "keeps the screen open through"),
  ],
  "call-budget": [
    [[SCRIPT, 'if (calls.length >= 30) return { status: "limited" };', ""]],
    web,
    inEngine("chromium", "answers thirty"),
  ],
  "proposal-fields": [
    [
      [
        SCRIPT,
        "if (!Object.hasOwn(rules, name)) return false;",
        "if (!Object.hasOwn(rules, name)) return true;",
      ],
    ],
    web,
    inEngine("chromium", "takes from a screen only"),
  ],
  "proposal-values": [
    [
      [
        SCRIPT,
        "return Array.isArray(rule) ? rule.includes(given) : Number.isSafeInteger(given) && given >= rule.min && given <= rule.max;",
        "return true;",
      ],
    ],
    web,
    inEngine("chromium", "takes from a screen only"),
  ],
  "proposal-shape": [
    [
      [
        SCRIPT,
        "if (!plain(line) || Object.keys(line).length !== 2 || !plain(line.data)) return false;",
        "if (!plain(line) || !plain(line.data)) return false;",
      ],
    ],
    web,
    inEngine("chromium", "takes from a screen only"),
  ],
  "proposal-count": [
    [[SCRIPT, "lines.length > 0 && lines.length <= 8 &&", "lines.length > 0 &&"]],
    web,
    inEngine("chromium", "takes from a screen only"),
  ],
  "offer-turn": [
    [[SCRIPT, "if (no) return answer(no.status);", ""]],
    web,
    inEngine("chromium", "opens the page of a proposal"),
  ],
  "offer-answer": [
    [
      [
        SCRIPT,
        'answer(status === "session" ? "permission_lost" : status);',
        'post({ type: "answer", id, answer: reply || { status } });',
      ],
    ],
    web,
    inEngine("chromium", "opens the page of a proposal"),
  ],
  "offer-period": [
    [
      [SCRIPT, "  if (period !== mine) reply = undefined, code = 0;\n", ""],
      [SCRIPT, "  stop.abort();\n", ""],
    ],
    web,
    inEngine("chromium", "throws away every answer"),
  ],
  "offer-gate": [
    [
      [
        SCRIPT,
        "await leave(config.propose, () => body, Date.now() + 30 * SECOND)",
        "await ask(config.propose, body, 30 * SECOND)",
      ],
    ],
    web,
    inEngine("chromium", "lets a call or a proposal leave"),
  ],
  "offer-note": [
    [[SCRIPT, "const say = (text) => {", 'const say = (text) => { note("");']],
    web,
    inEngine("chromium", "opens the page of a proposal"),
  ],
  "key-form": [
    [[KEYED, 'Object.keys(options).every((name) => name === "key" || name === "open") &&', ""]],
    web,
    inEngine("chromium", "sends the key of a proposal"),
  ],
  "key-argument": [
    [[FRAME, "ask(options === undefined ?", "ask(!options ?"]],
    web,
    inEngine("chromium", "sends the key of a proposal"),
  ],
  "key-closed": [
    [[SCRIPT, "options: keyed },", "options: plain },"]],
    web,
    inEngine("chromium", "closes for every message outside the closed form"),
  ],
  "key-checks": [
    [[SCRIPT, '"unavailable", "different", "exists"]', '"unavailable"]']],
    web,
    inEngine("chromium", "sends the key of a proposal"),
  ],
  "key-body": [
    [[PROPOSE, '"key":"(${KEY})"', '"key":"([^"]*)"']],
    offer,
    "refuses a key in any other form",
  ],
  "key-known": [
    [[HOST, "await takesProposalKeys(pool)", "true"]],
    offer,
    "refuses a key in any other form",
  ],
  "key-different": [
    [
      [
        PROPOSE,
        'if (found.status === "different" && open !== "true") return reply("different");',
        "",
      ],
    ],
    offer,
    "opens the quote of a key",
  ],
  "key-open": [[[PROPOSE, ' && open !== "true"', ""]], offer, "opens the quote of a key"],
  "key-plugin": [
    [[CORE + "quote-proposal.ts", "${companyId}:${pluginId}:", "${companyId}:"]],
    lines,
    "gives one proposal to a key",
  ],
  "key-letters": [
    [[CORE + "quote-proposal.ts", 'uuidOf(key, "a key").toLowerCase()', 'uuidOf(key, "a key")']],
    lines,
    "gives one proposal to a key",
  ],
  "offer-forgotten": [
    [[CORE + "quote-proposal.ts", "[[proposal, ...lineIds(proposal)]]", "[[lineId(proposal, 0)]]"]],
    lines,
    "finds a proposal after the history",
  ],
  "offer-origin": [
    [
      [
        PROPOSE,
        'if (!sameOrigin(request.headers, authSettings().baseURL)) return reply("session", 403);',
        "",
      ],
    ],
    offer,
    "says why a proposal does not open",
  ],
  "offer-kinds": [
    [
      [
        PROPOSE,
        'if (!lines.every(({ kind }) => Object.hasOwn(live.lines, kind))) return reply("invalid", 400);',
        "",
      ],
    ],
    offer,
    "says why a proposal does not open",
  ],
  "offer-refused": [
    [[PROPOSE, 'if (problem) return reply("refused", 200, { text: problem });', ""]],
    offer,
    "says why a proposal does not open",
  ],
  "offer-form": [
    [[CORE + "quote-proposal.ts", "Object.keys(line).length === 2 &&", ""]],
    offer,
    "says why a proposal does not open",
  ],
  "offer-size": [
    [[CORE + "quote-proposal.ts", " || text.length > MAX_PROPOSAL_CHARS", ""]],
    offer,
    "says why a proposal does not open",
  ],
  "offer-reopened": [
    [[QUOTE + "page.tsx", "  if (used)\n", "  if (used && false)\n"]],
    offer,
    "saves a proposal once",
  ],
  "offer-first": [
    [
      [
        QUOTE + "page.tsx",
        "  if (used)\n",
        '  const line = { quantity: "1", category: null, discount: "" };\n  const box = { id: proposal, contactId: contact, quoteId: "", discount: "", lines: lines.map((one) => ({ ...one, ...line })) };\n  if (used && !("problem" in (await showProposal(pool, company, person, box, locale))))\n',
      ],
    ],
    offer,
    "saves a proposal once",
  ],
  "offer-letters": [
    [
      [
        CORE + "quote-proposal.ts",
        'uuidOf(id, "a proposal").toLowerCase()',
        'uuidOf(id, "a proposal")',
      ],
    ],
    lines,
    "saves a proposal in one place",
  ],
  "offer-waits": [
    [
      [
        QUOTE + "actions.ts",
        'if ("problem" in now) return now;',
        'if ("problem" in now) return now;\n    return saveProposalAction({ ...save, seen: now.view.lines.flatMap(({ seen }) => seen ?? []), total: now.view.seenTotal });',
      ],
    ],
    offer,
    "shows the new summary when a price changes",
  ],
  "offer-twice": [
    [
      [CORE + "quote-proposal.ts", "if (used) return { used };", ""],
      [CORE + "quote-proposal.ts", "if (saved) return { used: saved };", ""],
    ],
    offer,
    "saves a proposal once",
  ],
  "offer-total": [
    [
      [
        CORE + "quote-proposal.ts",
        "if (TOTAL.some((part) => now[part] !== save.total?.[part])) throw new QuoteTotalError();",
        "",
      ],
    ],
    lines,
    "saves nothing when the total of the draft",
  ],
  "refusal-closes": [
    [[SCRIPT, 'end(Object.hasOwn(config.text.ended, status) ? status : "failed");', ""]],
    web,
    inEngine("chromium", "closes when the person"),
  ],
  "two-minutes": [
    [[SCRIPT, 'if (age >= CONFIRM_WITHIN && now >= grace) return end("offline");', ""]],
    web,
    inEngine("chromium", "asks every thirty"),
  ],
  "weak-network": [
    [[SCRIPT, 'if (status !== "busy") say(config.text.lost);', 'end("offline");']],
    web,
    inEngine("chromium", "asks every thirty"),
  ],
  "cover-after-sleep": [
    [[SCRIPT, "  cover(config.text.checking);\n", ""]],
    web,
    inEngine("chromium", "covers the screen"),
  ],
  "check-after-return": [
    [[SCRIPT, "  silent = 0;\n  next();\n", "  silent = 0;\n"]],
    web,
    inEngine("chromium", "uncovers the screen"),
  ],
  "ready-after-return": [
    [[SCRIPT, 'if (good) cover("");', 'cover("");']],
    web,
    inEngine("chromium", "uncovers the screen"),
  ],
  "shared-screen": [
    [
      [
        SCRIPT,
        'if (el("who") && el("who").textContent !== text) el("who").textContent = text;',
        'el("who").hidden = text === config.text.contact; if (!el("who").hidden) el("who").textContent = text;',
      ],
    ],
    web,
    inEngine("chromium", "shows the name"),
  ],
  "name-at-opening": [
    [
      [
        SCRIPT,
        'el("title").focus();\nsetInterval',
        'el("title").focus();\nel("name").click();\nsetInterval',
      ],
    ],
    web,
    inEngine("chromium", "shows the name"),
  ],
  "late-name": [
    [[SCRIPT, "  if (!wanted) next();\n", ""]],
    web,
    inEngine("chromium", "shows the name"),
  ],
  "older-period": [
    [
      [SCRIPT, "  stop.abort();\n", ""],
      [SCRIPT, "while (answer.mine !== period);", "while (false);"],
      [SCRIPT, "    if (mine !== period) continue;\n", ""],
    ],
    web,
    inEngine("webkit", "throws away every answer"),
  ],
  gate: [
    [[SCRIPT, "  while (!over && !good && Date.now() < until) await wait(SECOND / 10);\n", ""]],
    web,
    inEngine("chromium", "lets a call or a proposal leave"),
  ],
  "after-the-end": [
    [
      [SCRIPT, "if (!over) stop = new AbortController();", "stop = new AbortController();"],
      [SCRIPT, "return over || left <= 0 ||", "return left <= 0 ||"],
    ],
    web,
    inEngine("chromium", "lets nothing leave"),
  ],
  "joined-checks": [
    [[SCRIPT, "    await wait(askedAt + SECOND - performance.now());\n", ""]],
    web,
    inEngine("chromium", "joins quick returns"),
  ],
  "second-names": [
    [[SCRIPT, "  if (named) showList();", "  if (choosing) showList();"]],
    web,
    inEngine("chromium", "lets a person choose"),
  ],
  "second-suggested": [
    [
      [
        SCRIPT,
        'type: "radio", name: "person", value: id }',
        'type: "radio", name: "person", value: id, checked: linked }',
      ],
    ],
    web,
    inEngine("chromium", "lets a person choose"),
  ],
  "second-answer": [
    [
      [
        SCRIPT,
        '  closeWindow("chosen");',
        '  post({ type: "answer", id: asked, answer: { status: "chosen", id: value } });\n  asked = undefined;\n  closeWindow("chosen");',
      ],
    ],
    web,
    inEngine("chromium", "lets a person choose"),
  ],
  "second-argument": [
    [[FRAME, 'options === undefined ? "first" : options?.person', 'options?.person ?? "first"']],
    web,
    inEngine("chromium", "lets a person choose"),
  ],
  "second-names-both": [
    [[SCRIPT, '...(second && { otherId: person === "second" ? config.contactId : second })', ""]],
    web,
    inEngine("chromium", "lets a person choose"),
  ],
  "second-insists": [
    [[SCRIPT, "declined > 2", "declined > 9"]],
    web,
    inEngine("chromium", "answers cancelled"),
  ],
  "second-lost": [
    [[SCRIPT, '    if (sent && right !== "ok") return loseSecond();\n', ""]],
    web,
    inEngine("chromium", "empties only"),
  ],
  "second-fixed": [
    [[SCRIPT, "if (taken || asked !== undefined", "if (asked !== undefined"]],
    web,
    inEngine("chromium", "empties only"),
  ],
  "second-late": [
    [[SCRIPT, 'const gone = () => person === "second" && !second;', "const gone = () => false;"]],
    web,
    inEngine("chromium", "empties only"),
  ],
  "second-list-hidden": [
    [[SCRIPT, "  other();\n  hideList();\n", "  other();\n"]],
    web,
    inEngine("chromium", "takes the names out"),
  ],
  "second-keyboard": [
    [
      [
        SCRIPT,
        'document.activeElement === frame) end("failed");',
        "document.activeElement === frame) return;",
      ],
    ],
    web,
    inEngine("webkit", "ends the screen when a script"),
  ],
  "second-list-card": [
    [[LIST, '    if (live.people !== 2) return reply("missing");\n', ""]],
    web,
    inEngine("chromium", "lists contacts only"),
  ],
  "second-list-right": [
    [
      [
        LIST,
        '    if (live.status !== "ok") return reply(live.status);\n    if (live.people !== 2)',
        '    if (live.status === "ok" && live.people !== 2)',
      ],
    ],
    web,
    inEngine("chromium", "lists contacts only"),
  ],
  "second-right": [
    [
      [
        `${CORE}plugin-screen.ts`,
        'second: second ? "ok" : "permission_lost"',
        'second: second || !second ? "ok" : "permission_lost"',
      ],
    ],
    db,
    "asks for the right on both contacts",
  ],
  "second-card": [
    [[`${CORE}plugin-screen.ts`, "(live.people !== 2 || !isOther", "(!isOther"]],
    db,
    "asks for the right on both contacts",
  ],
  "second-call-card": [
    [[`${CORE}plugin-runner/interactive.ts`, "(people === 2 && isOther", "(isOther"]],
    db,
    "asks for the right on both contacts",
  ],
  "second-call-right": [
    [
      [
        `${CORE}plugin-runner/interactive.ts`,
        '  if (before.answer) return before.answer;\n  if (!(await mayUseOther())) return refused("permission_lost");\n',
        "  if (before.answer) return before.answer;\n",
      ],
    ],
    db,
    "asks for the right on both contacts",
  ],
  "second-save-right": [
    [
      [
        `${CORE}plugin-runner/interactive.ts`,
        '  // The call can have waited for its turn, and worked for seconds.\n  if (!(await mayUseOther())) return refused("permission_lost");\n',
        "",
      ],
    ],
    db,
    "asks for the right on both contacts",
  ],
  "second-number": [
    [[`${CARD}screens.ts`, "minimum: 2, maximum: 2", "minimum: 1, maximum: 3"]],
    card,
    "takes a second contact only",
  ],
  "name-in-title": [
    [
      [
        SCRIPT,
        "who(name || undefined);",
        'if (name) document.title = el("who").textContent = name;',
      ],
    ],
    web,
    inEngine("chromium", "shows the name"),
  ],
  "password-note": [
    [[PAGE, 't("plugins.screen.password")', '""']],
    web,
    inEngine("chromium", "keeps the bar"),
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
  "wait-when-busy": [
    [[HOST, "wait <= 800", "wait <= 0"]],
    web,
    inEngine("chromium", "opens after a moment"),
  ],
  "check-origin": [
    [
      [
        QUESTION,
        'if (!sameOrigin(request.headers, authSettings().baseURL)) return reply("session", 403);',
        "",
      ],
    ],
    web,
    inEngine("chromium", "answers the check"),
  ],
  "check-package": [
    [[CHECK, "      packageDigest,\n", ""]],
    web,
    inEngine("chromium", "closes when the package"),
  ],
  "published-tab": [
    [[TABS, "content: { title, messages, blocks: [] }", "content: tab.content"]],
    ["apps/web", "db", "test/db/published-plugins.db.test.ts"],
    "any entry of a published installation: runner busy",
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
    "screens of the sample plugin",
  ],
  "contact-opening": [
    [
      [
        CORE + "plugin-screen.ts",
        "if (!(await hasContact(business, companyId, actor, contactId)))",
        "if (false)",
      ],
    ],
    db,
    "answers one thing",
  ],
  "contact-call": [
    [
      [
        CORE + "plugin-runner/interactive.ts",
        'if (!(await hasContact(business, companyId, actor, contactId))) return refused("permission_lost");',
        "",
      ],
    ],
    db,
    "answers one thing",
  ],
  "contact-lost": [
    [
      [
        CORE + "plugin-runner/interactive.ts",
        'if (!(await hasContact(business, companyId, actor, contactId)))\n      return refused("permission_lost");',
        "",
      ],
    ],
    db,
    "answers one thing",
  ],
  "saved-step": [
    [[CORE + "plugin-context.ts", "check.once?.key ?? null,", "null,"]],
    db,
    "keeps a step",
  ],
  "screen-contact": [
    [
      [
        CORE + "plugin-screen.ts",
        'if (!(await mayUse(contactId))) return { status: "permission_lost" };',
        "if (!(await mayUse(contactId))) return live;",
      ],
    ],
    db,
    "screens of the sample plugin",
  ],
  "call-package": [
    [
      [
        CORE + "plugin-runner/interactive.ts",
        "if (screen && screen.packageDigest !== pkg.packageDigest)",
        "if (false)",
      ],
    ],
    db,
    "screens of the sample plugin",
  ],
  "call-operation": [
    [
      [
        CORE + "plugin-runner/interactive.ts",
        "id === screen.id &&\n        operations.includes(operation)",
        "id === screen.id",
      ],
    ],
    db,
    "screens of the sample plugin",
  ],
  "call-screen": [
    [
      [
        CORE + "plugin-runner/interactive.ts",
        "id === screen.id &&\n        operations.includes(operation)",
        "operations.includes(operation)",
      ],
    ],
    db,
    "screens of the sample plugin",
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
    "screens of the sample plugin",
  ],
  "restored-files": [
    [[CORE + "plugins.ts", 'if (screens !== "ok") return answer("integrity_mismatch");', ""]],
    db,
    "screens of the sample plugin",
  ],
  "enabled-files": [
    [[CORE + "plugins.ts", 'if (screens === "mismatch")', "if (false)"]],
    db,
    "screens of the sample plugin",
  ],
  "unsigned-screens": [
    [
      [
        CORE + "plugins.ts",
        "if (manifest.screens || manifest.personalDocuments)",
        "if (manifest.personalDocuments)",
      ],
    ],
    db,
    "screens of the sample plugin",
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
    "screens of the sample plugin",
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
    "screens of the sample plugin",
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
    [
      [
        CORE + "price-exam.ts",
        "const product = seenText(raw.product);",
        "const { product } = raw;",
      ],
    ],
    exam,
    "refuses a name with a character",
  ],
  "fragment-router": [
    [[FRAGMENT, 'window.history.replaceState(null, "", next)', "undefined"]],
    fragment,
    "forgets the code when the router listens",
  ],
  "fragment-later": [
    [
      [FRAGMENT, "window.setTimeout(() => {", "(() => {"],
      [FRAGMENT, "}, 0);", "})();"],
    ],
    fragment,
    "forgets the code when the router listens",
  ],
  "fragment-at-once": [
    [[FRAGMENT, 'window.history.replaceState(window.history.state, "", next);', ""]],
    fragment,
    "forgets the code when the router listens",
  ],
  "fragment-elsewhere": [
    [[FRAGMENT, "if (now === next) ", ""]],
    fragment,
    "a page that the person has opened since",
  ],
  "fragment-sign-in": [
    [["apps/web/app/sign-in/link-again.tsx", "    clearFragment();\n", ""]],
    ["apps/web", "unit", "test/link-again.test.tsx"],
    "takes the code of a link out of the address",
  ],
  "typed-name": [
    [[CORE + "catalog.ts", "requireSeen(value, field)", "value"]],
    typed,
    "refuses an invisible character in the product",
  ],
  "typed-title": [
    [[QUOTES, 'requireSeenTrimmed(value, "title")', "value.trim()"]],
    typed,
    "refuses an invisible character in the quote",
  ],

  "typed-note": [
    [[QUOTES, 'requireSeenTrimmed(value, "line")', "value.trim()"]],
    typed,
    "refuses an invisible character in the note",
  ],

  "typed-confirmation": [
    [
      [
        CORE + "order-production.ts",
        'requireSeenTrimmed(completion.confirmedBy, "confirmed")',
        "completion.confirmedBy.trim()",
      ],
    ],
    typed,
    "refuses an invisible character in the confirmation",
  ],
  "typed-order": [
    [[QUOTE_ACTIONS, "(price|discount|invisible)_", "(price|discount)_"]],
    typed,
    "refuses an invisible character in the note of an order",
  ],
  "typed-order-confirmation": [
    [[QUOTE_ACTIONS, "error instanceof UnseenTextError ? code : ", ""]],
    typed,
    "refuses an invisible character in the confirmation",
  ],
  "typed-price": [
    [[QUOTE_ACTIONS, "requireSeenTrimmed(text(form, name), field)", "text(form, name).trim()"]],
    linePrice,
    "refuses a price with a character",
  ],
  "typed-discount": [
    [
      [
        QUOTE_ACTIONS,
        'requireSeenTrimmed(text(form, "discount"), "discount")',
        'text(form, "discount").trim()',
      ],
    ],
    discounts,
    "refuses an amount with a character",
  ],
  "typed-place": [
    [[QUOTE_ACTIONS, "error instanceof UnseenTextError && place", "false && place"]],
    discounts,
    "refuses an amount with a character",
  ],
  "typed-beside": [
    [[QUOTE_VIEW, "wrong?.field === field && wrong.at === at", "wrong?.field === field"]],
    linePrice,
    "refuses a price with a character",
  ],
  "typed-open": [
    [[QUOTE_VIEW, '<details open={problem("price", line.id) !== undefined}>', "<details>"]],
    linePrice,
    "refuses a price with a character",
  ],
  "typed-shop-note": [
    [
      [
        "apps/web/app/vendite/document-actions.ts",
        'requireSeenTrimmed(typed, "note")',
        "typed.trim()",
      ],
    ],
    ["apps/web", "unit", "test/shop-check.test.tsx"],
    "names the note with a character",
  ],
  "typed-shop-spaces": [
    [
      [
        "apps/web/app/vendite/document-actions.ts",
        'requireSeenTrimmed(typed, "note")',
        'requireSeenTrimmed(typed.replace(/\\s+/g, " "), "note")',
      ],
    ],
    ["apps/web", "unit", "test/shop-check.test.tsx"],
    "names the note with a character",
  ],
  "typed-box-discount": [
    [["apps/web/lib/quote-proposal.ts", 'requireSeenTrimmed(raw, "discount")', "raw.trim()"]],
    typed,
    "refuses the same marks in the numbers of a proposal",
  ],
  "seen-pair": [[[UNSEEN, "\\p{Cs}", ""]], seen, "refuses the first half of a pair"],
  "seen-trim": [
    [[UNSEEN, "requireSeen(text.replace(", "requireSeen(text.trim().replace("]],
    seen,
    "cuts the spaces at the ends only after the check",
  ],
  "import-pair": [
    [[CORE + "price-exam.ts", "NAME.test(value) && ", ""]],
    exam,
    "refuses a name with a character",
  ],
  "notice-focus": [
    [["apps/web/ui/directory-rows.tsx", 'if (getComputedStyle(banner).display !== "none") ', ""]],
    ["apps/web", "unit", "test/notice-focus.test.tsx"],
    "goes to the notice for a phone",
  ],
  "notice-order": [
    [
      [
        "apps/web/app/contacts/(list)/page.tsx",
        'holder={holder} place="phone"',
        'holder={holder} place="wide"',
      ],
    ],
    ["apps/web", "db", "test/db/contacts.db.test.tsx"],
    "puts the notice of the list where the eye sees it",
  ],
  "typed-assistant": [
    [["packages/mcp/src/writes.ts", "e instanceof core.UnseenTextError ||", ""]],
    ["packages/mcp", "db", "test/writes.db.test.ts"],
    "reads the catalogue and drafts without discounts",
  ],
  "typed-free-emoji": [
    [[QUOTES, 'if (free && EMOJI_MARKS.test(body)) throw new QuotePriceError("text");', ""]],
    ["packages/core", "db", "test/db/line-price.db.test.ts"],
    "refuses a negative price",
  ],

  "typed-proposal": [
    [[QUOTES, 'requireSeenTrimmed(value, "title")', "value.trim()"]],
    offer,
    "saves a proposal once",
  ],

  "import-list-space": [
    [[CORE + "price-exam.ts", "seenText(name) ?? name", "name"]],
    exam,
    "reads a space of a web page",
  ],
  "seen-space": [[[UNSEEN, 'text.replace(SPACES, " ")', "text"]], seen, "makes an ordinary space"],
  "seen-selector": [
    [[UNSEEN, "(?<=\\p{ExtPict})[", "["]],
    seen,
    "refuses a selector after a letter",
  ],
  "seen-joiner-before": [
    [[UNSEEN, "(?<=\\p{ExtPict}[\\uFE0E\\uFE0F\\p{EMod}]?)", ""]],
    seen,
    "refuses a joiner between a letter and an emoji",
  ],
  "seen-joiner-after": [
    [[UNSEEN, "\\u200D(?=\\p{ExtPict})", "\\u200D"]],
    seen,
    "refuses a joiner after an emoji",
  ],
  "seen-keycap": [[[UNSEEN, "(?=\\u20E3)", ""]], seen, "refuses a selector after a digit"],
  "seen-flag": [
    [[UNSEEN, "(?<=\\u{1F3F4})", ""]],
    seen,
    "refuses the letters of a flag after a letter",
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
  "theme-mode": [
    [[DRESS, 'themes.mode === "system" ? (device', "true ? (device"]],
    web,
    looks("chromium", "is the one of the company"),
  ],
  "theme-device": [
    [[DRESS, 'device.addEventListener("change", () => dress());', ""]],
    web,
    looks("webkit", "is the one of the company"),
  ],
  "theme-frozen": [
    [[FRAME, "colors: Object.freeze(given.colors)", "colors: given.colors"]],
    web,
    looks("firefox", "is the one of the company"),
  ],
  "theme-follows": [
    [[SCRIPT, "if (answer.reply.themes) {", "if (false) {"]],
    web,
    looks("chromium", "changes while the screen is open"),
  ],
  "theme-kept": [
    [
      [
        SCRIPT,
        "if (answer.reply.themes) {\n      dress(answer.reply.themes);",
        "{\n      dress(answer.reply.themes ?? config.themes);",
      ],
    ],
    web,
    looks("chromium", "changes while the screen is open"),
  ],
  "theme-size": [
    [
      [
        "examples/workshop/screens/guide.css",
        "font-size: calc(100% * var(--weft-text-scale));",
        "",
      ],
    ],
    web,
    "sample screen in chromium\\W+cuts no text",
  ],
  "theme-bar-row": [
    [[DRESS, 'look.textScale > 1 ? "wrap" : "nowrap"', '"nowrap"']],
    web,
    "sample screen in chromium\\W+cuts no text",
  ],
  "theme-font-list": [
    [[FONT, "FONTS.find((font) => font === asked)", "asked as (typeof FONTS)[number]"]],
    fonts,
    "gives the four fonts",
  ],
  "theme-font-person": [
    [[FONT, "await requirePerson(request.headers);", ""]],
    fonts,
    "gives the four fonts",
  ],
  "theme-names": [
    [
      [
        CARD + "document-style.ts",
        "!customName.test(found) && !ofWeft.has(found)",
        '!customName.test(found) && !found.startsWith("--weft-")',
      ],
    ],
    style,
    "reads the look of the company",
  ],
  "theme-set": [
    [[CARD + "document-style.ts", "/^--(?!weft)[a-z]", "/^--[a-z]"]],
    style,
    "reads the look of the company",
  ],
  "theme-copy": [
    [
      [
        CORE + "plugin-runner/interactive.ts",
        "template: JSON.stringify(frozen)",
        "template: JSON.stringify(template)",
      ],
    ],
    db,
    "keeps the look of the company",
  ],
  "theme-paper": [
    [
      [
        CORE + "plugin-runner/interactive.ts",
        '(await readAppearance(business, companyId, actor)).theme, "light")',
        '(await readAppearance(business, companyId, actor)).theme, "dark")',
      ],
    ],
    db,
    "keeps the look of the company",
  ],
  "theme-white": [
    [[PAPER, "main{color-scheme:light;", "main{"]],
    paper,
    onPaper("chromium", "keeps the look"),
  ],
  "theme-bar-font": [
    [[PAPER, "if (face) document.fonts.add(face);", ""]],
    paper,
    onPaper("webkit", "keeps the look"),
  ],
  "scene-opener": [[[WINDOW, "window.opener = null;\n", ""]], web, second("shows the present")],
  "scene-storage": [
    [[WINDOW, "try { sessionStorage.clear(); } catch {}", ""]],
    web,
    second("shows the present"),
  ],
  "scene-asks": [
    [
      [
        FRAME,
        'if (inWindow) for (const id of [...waiting.keys()]) settle(id, { status: "invalid" });',
        "",
      ],
    ],
    web,
    second("shows the present"),
  ],
  "scene-form": [
    [[SCRIPT, "suits(value, config.scene) && ", ""]],
    web,
    second("takes only the closed"),
  ],
  "scene-size": [
    [
      [FRAME, "if (text.length <= ${MAX_SCENE}) made", "made"],
      [SCRIPT, " && new TextEncoder().encode(JSON.stringify(value)).length <= 65536", ""],
    ],
    web,
    second("takes only the closed"),
  ],
  "scene-wrong": [
    [[SCRIPT, "put(right ? value : null);", "if (right) put(value);"]],
    web,
    second("takes only the closed"),
  ],
  "scene-blank": [
    [[WINDOW, "if (!data.scene) strip();", ""]],
    web,
    second("takes only the closed"),
  ],
  "scene-slider": [
    [[FRAME, "const SCENE_EVERY_MS = 340;", "const SCENE_EVERY_MS = 10;"]],
    web,
    second("sends a slider"),
  ],
  "scene-end": [
    [
      [
        SCRIPT,
        '  if (link) link.postMessage({ type: "end" });\n  if (sceneWindow) sceneWindow.close();\n',
        "",
      ],
    ],
    web,
    second("empties and closes"),
  ],
  "scene-silent": [
    [[WINDOW, "if (now - heardAt > SILENT && held) {", "if (false) {"]],
    web,
    second("takes the picture away"),
  ],
  "scene-gone": [
    [[WINDOW, "if (now - heardAt > GONE) return leave();", ""]],
    web,
    second("takes the picture away"),
  ],
  "scene-hidden": [
    [[SCRIPT, "const paused = !good || document.hidden;", "const paused = !good;"]],
    web,
    second("pauses while"),
  ],
  "scene-unchecked": [
    [[SCRIPT, "const paused = !good || document.hidden;", "const paused = document.hidden;"]],
    web,
    second("pauses while"),
  ],
  "scene-waits": [
    [[SCRIPT, "held !== number && (scene === null || !paused)", "held !== number"]],
    web,
    second("pauses while"),
  ],
  "scene-second-lost": [
    [[SCRIPT, "  second = undefined;\n  put(null);", "  second = undefined;"]],
    web,
    second("empties when the second"),
  ],
  "scene-older": [
    [[SCRIPT, 'if (lost !== (taken && !second)) return answer("replaced");', ""]],
    web,
    second("empties when the second"),
  ],
  "scene-messages": [
    [
      [
        WINDOW,
        'if (!type || type === "close" || messages.length > 60) return leave();',
        'if (type === "close") return leave();',
      ],
    ],
    web,
    second("ends for any message"),
  ],
  "scene-source": [
    [[SCRIPT, "source !== sceneWindow || origin !== location.origin || ", ""]],
    web,
    second("ends for any message"),
  ],
  "scene-same-form": [
    [[SUITS, "Number.isInteger(value)", "Number.isFinite(value)"]],
    form,
    "scene",
  ],
  "scene-text": [
    [
      [
        CARD + "screens.ts",
        'return value.type !== "string" || value.enum !== undefined;',
        "return true;",
      ],
    ],
    card,
    "takes a scene only",
  ],
  "scene-fields": [
    [[CARD + "screens.ts", " && sceneFields(rule).length > 0", ""]],
    card,
    "takes a scene only",
  ],
  "left-mark": [
    [[SCRIPT, '  leftAt = Date.now();\n  mark("");\n', ""]],
    web,
    inEngine("firefox", "opens again in the same tab"),
  ],
  "slow-mark": [
    [[SCRIPT, "now - leftAt > 30 * SECOND && !marked()", "!marked()"]],
    web,
    inEngine("firefox", "opens again in the same tab"),
  ],
  "stayed-mark": [
    [[SCRIPT, "  if (now - leftAt > 30 * SECOND && !marked()) mark(location.pathname);\n", ""]],
    web,
    inEngine("chromium", "opens again in the same tab"),
  ],
  "consent-first": [
    [
      [
        SCRIPT,
        '  answer("opened");\n  question = { purpose, person };',
        "  question = { purpose, person };",
      ],
      [
        SCRIPT,
        '  el("consent-title").focus();\n  readQuestion();',
        '  el("consent-title").focus();\n  readQuestion().then(() => answer("opened"));',
      ],
    ],
    web,
    asks("opens Weft"),
  ],
  "consent-covers": [
    [[SCRIPT, 'covered || choosing || question ? "hidden"', 'covered || choosing ? "hidden"']],
    web,
    asks("opens Weft"),
  ],
  "consent-one-card": [
    [[SCRIPT, "if (question || choosing || proposing", "if (choosing || proposing"]],
    web,
    asks("opens Weft"),
  ],
  "consent-propose": [
    [[SCRIPT, '  if (question) return answer("busy");\n', ""]],
    web,
    asks("opens Weft"),
  ],
  "consent-window": [
    [
      [
        SCRIPT,
        "asked !== undefined || question || declined > 2",
        "asked !== undefined || declined > 2",
      ],
    ],
    web,
    asks("opens Weft"),
  ],
  "consent-empty": [
    [[SCRIPT, "  question = undefined;\n  clearCard();", "  question = undefined;"]],
    web,
    asks("opens Weft"),
  ],
  "consent-which": [
    [[CONSENT, '["yes", "no", "revoked"].includes(option.status)', 'option.status === "yes"']],
    web,
    asks("shows the same card"),
  ],
  "consent-change": [
    [[SCRIPT, "  if (!reply.answered) return choose(refused);", "  return choose(refused);"]],
    web,
    asks("shows the same card"),
  ],
  "consent-insists": [
    [
      [
        SCRIPT,
        ' || closings >= most) return answer("unavailable")',
        ') return answer("unavailable")',
      ],
    ],
    web,
    asks("closes three"),
  ],
  "consent-close": [
    [[SCRIPT, '  if (type === "close" && question) return void (leaving = true);\n', ""]],
    web,
    asks("closes three"),
  ],
  "consent-offline": [
    [[SCRIPT, 'proposing || el("status").textContent ||', "proposing ||"]],
    web,
    asks("closes three"),
  ],
  "consent-purpose": [
    [[SCRIPT, '  if (!config.consents.includes(purpose)) return answer("invalid");\n', ""]],
    web,
    asks("asks the second contact"),
  ],
  "consent-no-second": [
    [
      [
        SCRIPT,
        '  if (person === "second" && !second) return answer("no_second");\n  // One card',
        "  // One card",
      ],
    ],
    web,
    asks("asks the second contact"),
  ],
  "consent-second-lost": [
    [[SCRIPT, '  if (question && question.person === "second") closeQuestion();\n', ""]],
    web,
    asks("asks the second contact"),
  ],
  "consent-forgets": [[[SCRIPT, "  hideRelatives();\n", ""]], web, asks("names a relative")],
  "consent-guardian": [
    [
      [
        SCRIPT,
        "guardian.hidden = guardian.disabled = !reply.guardian;",
        "guardian.hidden = guardian.disabled = false;",
      ],
    ],
    web,
    asks("names a relative"),
  ],
  "consent-choosing": [
    [[SCRIPT, "if (question || choosing || proposing", "if (question || proposing"]],
    web,
    asks("waits for its turn"),
  ],
  "consent-proposing": [
    [[SCRIPT, "if (question || choosing || proposing ||", "if (question || choosing ||"]],
    web,
    asks("waits for its turn"),
  ],
  "consent-late": [
    [
      [
        SCRIPT,
        "  if (over || turn !== mine) return;\n  if (reply && reply.status",
        "  if (over) return;\n  if (reply && reply.status",
      ],
    ],
    web,
    asks("waits for its turn"),
  ],
  "consent-keyboard": [
    [[SCRIPT, 'choosing || (question && !el("consent-minor").hidden)', "choosing"]],
    web,
    asks("ends when the script"),
  ],
  "consent-named": [
    [[CONSENT, '    if (!live.consents.includes(purpose)) return reply("missing");\n', ""]],
    web,
    asks("answers only its own"),
  ],
  "consent-may-ask": [[[CONSENT, " && each.writable", ""]], web, asks("answers only its own")],
  "consent-closed-form": [
    [
      [
        CONSENT,
        "(family !== undefined && family !== true) ||\n    Object.keys(rest).length",
        "(family !== undefined && family !== true)",
      ],
    ],
    web,
    asks("answers only its own"),
  ],
  "consent-reference": [
    [
      [
        CARD + "validate.ts",
        "if (!Object.hasOwn(manifest.data.consentRequests ?? {}, purpose))",
        "if (false)",
      ],
    ],
    card,
    "asks only for consent",
  ],
  "consent-summary": [
    [
      [
        CARD + "summary.ts",
        "It can ask for: ${operations}.${display}${consent} What",
        "It can ask for: ${operations}.${display} What",
      ],
    ],
    card,
    "asks only for consent",
  ],
};

runMutants(rows);
