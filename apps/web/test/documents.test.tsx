// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The supplier documents of a quote, with the real component. The answers of the actions and of
// the access check are held, and arrive in every order. Synthetic data only.
import { setImmediate } from "node:timers";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Held<T> = { mode: string; answer: (value: T) => void };
const { actions } = vi.hoisted(() => ({ actions: [] as Held<object>[] }));
vi.mock("../app/vendite/document-actions", () => ({
  documentAction: (_: object, form: FormData) =>
    new Promise<object>((answer) => {
      actions.push({ mode: String(form.get("mode")), answer });
    }),
}));

import { Documents } from "../app/vendite/documents";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let checks: { body: object; answer: (response: Response | Promise<Response>) => void }[];
let leave: () => Promise<void>;

async function start(order = false) {
  actions.length = 0;
  checks = [];
  const place = document.body.appendChild(document.createElement("div"));
  const root = createRoot(place);
  const list = {
    fiscal: null,
    bound: true,
    active: true,
    suppliers: ["Joinery"],
    lines: ["line"],
    originals: [],
    links: [],
  };
  const block = order ? { order: "order" } : { lines: ["line"], accepted: true };
  const show = (lines = list.lines) =>
    act(async () => {
      root.render(
        <Documents quote="quote" person="person" it={false} {...block} list={{ ...list, lines }} />,
      );
    });
  await show();
  leave = async () => {
    // React holds the next page back while an action of this one still waits.
    for (let at = 0; at < actions.length; at++) await replyAction(at, {});
    act(() => root.unmount());
    place.remove();
  };
  return { place, show };
}

const yes = () => Response.json({ open: true });
const no = () => Response.json({ open: false }, { status: 403 });
const pdf = (id: string) => ({ id, pdf: `pdf-${id}`, excluded: ["note"], pendingIssue: true });
const link = (id: string) => ({ url: `/files/s?file=link-${id}`, message: "Document issued." });
const settle = (go: () => void) =>
  act(async () => {
    go();
    // The body of an answer and the state of an action each take a turn of the loop.
    for (let turn = 0; turn < 3; turn++) await new Promise((next) => setImmediate(next));
  });
const form = (mode: string) =>
  document.querySelector(`input[name=mode][value=${mode}]`)?.closest("form");
const submit = (mode: string) =>
  settle(() => form(mode)?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
const ask = () => settle(() => window.dispatchEvent(new Event("online")));
const replyAction = async (at: number, value: object) => settle(() => actions[at]?.answer(value));
const replyCheck = (at: number, value: Response | Promise<Response>) =>
  settle(() => checks[at]?.answer(value));

beforeEach(() => {
  vi.stubGlobal("fetch", (_: string, init: RequestInit) => {
    return new Promise<Response>((answer, fail) => {
      init.signal?.addEventListener("abort", () => fail(init.signal?.reason));
      checks.push({ body: JSON.parse(String(init.body)), answer });
    });
  });
});
afterEach(async () => {
  await leave();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("holds the rule in every order of six events", async () => {
  let runs = 0;
  let refusedRuns = 0;
  let sentences = 0;
  // Each run repeats the choices of the one before and changes the last that has another option.
  const choices: { at: number; of: number }[] = [];
  do {
    const { place, show } = await start();
    await submit("preview");
    await replyAction(0, pdf("first"));
    /** The actions in the order of their start. The page sends one at a time. */
    const started: { name: string; before: number; answer: object; ended?: boolean }[] = [];
    const names: string[] = [];
    let refusals = 0;
    let answered = 0;
    let asked = 0;
    const begin = (name: string, mode: string, answer: object) => async () => {
      started.push({ name, before: refusals, answer });
      await submit(mode);
    };
    // The answers of actions that the page has sent, in the order of the actions.
    const flush = async () => {
      for (;;) {
        const next = started[answered];
        if (!next?.ended || !actions[answered + 1]) return;
        answered++;
        await replyAction(answered, next.answer);
        // The server also renders the page again, with a new list.
        if ("url" in next.answer) await show();
      }
    };
    const end = (name: string) => async () => {
      const action = started.find((one) => one.name === name);
      if (action) action.ended = true;
      await flush();
    };
    const events = () => {
      const can: [string, () => Promise<unknown>][] = [];
      const ready = (name: string) => started.some((one) => one.name === name && !one.ended);
      const fresh = (name: string) => !started.some((one) => one.name === name);
      if (checks.length > asked) {
        can.push(["check good", () => replyCheck(asked++, yes())]);
        can.push([
          "check refused",
          () => {
            refusals++;
            return replyCheck(asked++, no());
          },
        ]);
      } else can.push(["start check", ask]);
      if (fresh("open")) can.push(["start open", begin("open", "preview", pdf("open"))]);
      for (const name of ["issue", "new link"])
        if (fresh(name) && (name === "issue" || !fresh("issue")) && form("confirm"))
          can.push([`start ${name}`, begin(name, "confirm", link(name.replace(" ", "-")))]);
      for (const name of ["open", "issue", "new link"])
        if (ready(name)) can.push([`end ${name}`, end(name)]);
      return can;
    };
    const holds = () => {
      const page = place.innerHTML;
      if (refusals) expect(page, names.join(", ")).not.toContain("pdf-first");
      for (const { before, answer } of started)
        if (before < refusals)
          for (const secret of ["pdf-open", "link-issue", "link-new-link"])
            if (JSON.stringify(answer).includes(secret))
              expect(page, names.join(", ")).not.toContain(secret);
    };
    for (let step = 0; step < 6; step++) {
      const can = events();
      const choice = choices[step] ?? { at: 0, of: can.length };
      choices[step] = choice;
      const [name, go] = can[choice.at] ?? ["", async () => undefined];
      names.push(name);
      await go();
      holds();
    }
    // In the end every answer arrives and every check is good.
    for (const action of started) action.ended = true;
    await flush();
    holds();
    while (checks.length > asked) await replyCheck(asked++, yes());
    holds();
    const last = started.findLast((one) => "url" in one.answer);
    if (last && last.before === refusals)
      expect(place.innerHTML, names.join(", ")).toContain(`link-${last.name.replace(" ", "-")}<`);
    if (last && last.before < refusals) {
      expect(place.textContent, names.join(", ")).toContain("The document may have been issued.");
      sentences++;
    }
    await leave();
    runs++;
    if (refusals) refusedRuns++;
    while (choices.length && (choices.at(-1)?.at ?? 0) + 1 >= (choices.at(-1)?.of ?? 0))
      choices.pop();
    const turn = choices.at(-1);
    if (turn) turn.at++;
  } while (choices.length);
  // Leaves a page for the clean up, and shows that both sides of the rule were reached.
  await start();
  expect({ runs, refusedRuns, sentences }).toEqual({
    runs: 1462,
    refusedRuns: 535,
    sentences: 472,
  });
}, 60_000);

it("asks about all that it listed, for the person who opened the page", async () => {
  const { show } = await start();
  await ask();
  expect(checks, "nothing to ask about").toHaveLength(0);
  await submit("preview");
  await ask();
  await ask();
  expect(checks, "one at a time, also while an action runs").toHaveLength(1);
  await replyCheck(0, yes());
  await replyAction(0, pdf("first"));
  // The page is rendered again without the line: it still asks about the file of that line.
  await show([]);
  await ask();
  expect(checks[1]?.body).toEqual({
    quote: "quote",
    person: "person",
    lines: ["line"],
    originals: [],
    writes: true,
  });
});

it.each<[string, () => Response | Promise<Response>]>([
  ["a no", () => Response.json({ open: false })],
  ["a refusal", no],
  ["an ended session", () => Promise.reject(new TypeError("redirect"))],
  ["an error", () => new Response("<html>", { status: 503 })],
  ["another answer", () => new Response("<html>")],
])("closes the block after %s", async (_, answer) => {
  const { place } = await start();
  await submit("preview");
  await replyAction(0, pdf("first"));
  expect(place.innerHTML).toContain("pdf-first");
  await ask();
  await replyCheck(0, answer());
  expect(place.innerHTML).not.toMatch(/pdf-first|note|value="confirm"/);
  expect(place.textContent).toContain("The document is no longer on this page.");
});

it("asks every 15 seconds and waits 20 seconds at most", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const late = new AbortController();
  const limit = vi.fn(() => late.signal);
  vi.stubGlobal("AbortSignal", { timeout: limit });
  const { place } = await start();
  await submit("preview");
  for (const count of [1, 2]) {
    await settle(() => vi.advanceTimersByTime(15_000));
    expect(checks).toHaveLength(count);
    if (count === 1) await replyCheck(0, yes());
  }
  expect(limit.mock.calls).toEqual([[20_000], [20_000]]);
  await settle(() => late.abort());
  expect(place.textContent).toContain("The document is no longer on this page.");
});

it("says what may have been issued, and names a link only for a supplier", async () => {
  for (const [order, words] of [
    [
      false,
      "The document may have been issued. The link is not shown here. A person who still has access finds it in the list and can create a new link there, which closes the previous one.",
    ],
    [
      true,
      "The document may have been issued. A person who still has access finds it in the list.",
    ],
  ] as const) {
    const { place } = await start(order);
    await submit("preview");
    await replyAction(0, pdf("first"));
    await submit("confirm");
    await ask();
    await replyCheck(0, no());
    await replyAction(1, order ? { id: "first", message: "Document issued." } : link("issue"));
    const said = [...place.querySelectorAll("[role=status]")].map((one) => one.textContent);
    expect(said).toEqual([words, "The document is no longer on this page. Open it again."]);
    expect(place.innerHTML).not.toContain("link-issue");
    if (!order) await leave();
  }
});

it("removes the link when the person closes every link", async () => {
  const { place } = await start();
  await submit("preview");
  await replyAction(0, pdf("first"));
  await submit("confirm");
  await replyAction(1, link("issue"));
  expect(place.innerHTML, "before the yes").not.toContain("link-issue");
  await replyCheck(0, yes());
  expect(place.innerHTML).toContain("link-issue");
  await submit("revoke");
  await replyAction(2, { message: "Links revoked." });
  expect(place.innerHTML).not.toContain("link-issue");
});
