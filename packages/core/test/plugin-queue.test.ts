// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { launchRequest } from "../src/plugin-runner/launcher-protocol.ts";
import {
  LauncherQueue,
  QUEUE_LIMITS,
  type QueueLimits,
  type QueueTicket,
  type Turn,
} from "../src/plugin-runner/launcher-queue.ts";
import { DEFAULT_LIMITS } from "../src/plugin-runner/linux.ts";
import { encode } from "../src/plugin-runner/protocol.ts";

const label = (n: number) => n.toString(16).padStart(64, "0");
const person = (caller: number, plugin = caller): QueueTicket => ({
  kind: "person",
  caller: label(caller),
  plugin: label(plugin),
});
const background: QueueTicket = { kind: "background" };
const settled = () => vi.advanceTimersByTimeAsync(0);

/** Records who runs, in order, and lets the test end each turn. */
function table(limits: Partial<QueueLimits> = {}) {
  const queue = new LauncherQueue({ ...QUEUE_LIMITS, ...limits });
  const ran: string[] = [];
  const refused: string[] = [];
  const turns = new Map<string, Turn>();
  const expired: string[] = [];
  let running = 0;
  let most = 0;
  function enter(name: string, ticket: QueueTicket, signal = new AbortController().signal) {
    void queue
      .enter(ticket, signal, () => expired.push(name))
      .then(
        (turn) => {
          most = Math.max(most, ++running);
          ran.push(name);
          turns.set(name, turn);
        },
        (error: { code: string }) => refused.push(`${name}:${error.code}`),
      );
  }
  async function leave(name: string) {
    running--;
    turns.get(name)?.release();
    await settled();
  }
  return { queue, ran, refused, expired, turns, enter, leave, most: () => most };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("gives one turn at a time, in order, and none to a call that comes between two turns", async () => {
  const t = table();
  for (const n of [1, 2, 3, 4, 5]) t.enter(`p${n}`, person(n));
  await settled();
  expect(t.ran).toEqual(["p1"]);
  t.turns.get("p1")?.release();
  // The turn is reserved for p2 before p2 can start.
  t.enter("late", person(9));
  await settled();
  expect(t.ran).toEqual(["p1", "p2"]);
  // A second release of an ended turn frees nothing.
  t.turns.get("p1")?.release();
  await settled();
  expect(t.ran).toEqual(["p1", "p2"]);
  for (const name of ["p2", "p3", "p4", "p5"]) await t.leave(name);
  expect(t.ran).toEqual(["p1", "p2", "p3", "p4", "p5", "late"]);
  expect(t.refused).toEqual([]);
});

it("keeps the turn for the only one who waits", async () => {
  const t = table();
  t.enter("p1", person(1));
  t.enter("p2", person(2));
  await settled();
  t.turns.get("p1")?.release();
  // Nobody waits any more and nobody runs yet: the turn already belongs to p2.
  t.enter("late", person(9));
  await settled();
  expect(t.ran).toEqual(["p1", "p2"]);
  await t.leave("p2");
  expect(t.ran).toEqual(["p1", "p2", "late"]);
});

it("bounds the waiting calls of each kind, of one person and of one plugin", async () => {
  const kinds = table();
  kinds.enter("holder", person(0));
  for (let n = 1; n <= QUEUE_LIMITS.person + 1; n++) kinds.enter(`p${n}`, person(n));
  for (let n = 1; n <= QUEUE_LIMITS.background + 1; n++) kinds.enter(`b${n}`, background);
  await settled();
  expect(kinds.refused).toEqual(["p9:runner_busy", "b5:runner_busy"]);
  expect(kinds.queue.waiting).toBe(QUEUE_LIMITS.person + QUEUE_LIMITS.background);

  const caller = table();
  caller.enter("holder", person(1));
  for (let n = 1; n <= QUEUE_LIMITS.perCaller + 1; n++) caller.enter(`c${n}`, person(1, n));
  caller.enter("other", person(2));
  await settled();
  expect(caller.refused).toEqual(["c4:runner_busy"]);

  const plugin = table();
  plugin.enter("holder", person(0));
  for (let n = 1; n <= QUEUE_LIMITS.perPlugin + 1; n++) plugin.enter(`p${n}`, person(n, 7));
  plugin.enter("other", person(20, 8));
  await settled();
  expect(plugin.refused).toEqual(["p7:runner_busy"]);
});

it("ends a wait with a refusal that can be retried", async () => {
  const t = table();
  t.enter("holder", person(0));
  t.enter("person", person(1));
  t.enter("job", background);
  await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.personWaitMs - 1);
  expect(t.refused).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.refused).toEqual(["person:runner_busy"]);
  await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.backgroundWaitMs - QUEUE_LIMITS.personWaitMs);
  expect(t.refused).toEqual(["person:runner_busy", "job:runner_busy"]);
  expect(t.queue.waiting).toBe(0);
  await t.leave("holder");
  t.enter("again", person(1));
  await settled();
  expect(t.ran).toEqual(["holder", "again"]);
});

it("ends a wait at the time that the caller has left, and never after its own limit", async () => {
  const t = table();
  t.enter("holder", person(0));
  t.enter("short", { ...background, waitMs: 2_000 });
  t.enter("long", { ...person(1), waitMs: 60_000 });
  await vi.advanceTimersByTimeAsync(1_999);
  expect(t.refused).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.refused).toEqual(["short:runner_busy"]);
  await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.personWaitMs - 2_000);
  expect(t.refused).toEqual(["short:runner_busy", "long:runner_busy"]);
  await t.leave("holder");
  // A free runner needs no wait at all.
  t.enter("late", { ...background, waitMs: 1 });
  await settled();
  expect(t.ran).toEqual(["holder", "late"]);
});

it("drops a caller that leaves and never runs it", async () => {
  const t = table();
  t.enter("holder", person(0));
  const leaves = new AbortController();
  t.enter("gone", person(1), leaves.signal);
  t.enter("stays", person(2));
  await settled();
  leaves.abort();
  await settled();
  expect(t.refused).toEqual(["gone:stopped"]);
  await t.leave("holder");
  expect(t.ran).toEqual(["holder", "stays"]);
  const before = new AbortController();
  before.abort();
  t.enter("late", person(3), before.signal);
  await settled();
  expect(t.refused).toEqual(["gone:stopped", "late:stopped"]);
});

it("lets no kind starve the other", async () => {
  const people = table();
  people.enter("p0", person(0));
  people.enter("job", background);
  for (let n = 1; n <= 6; n++) people.enter(`p${n}`, person(n));
  await settled();
  // People keep coming for as long as the job waits.
  for (let n = 0; n < 8 && !people.ran.includes("job"); n++) {
    people.enter(`more${n}`, person(50 + n));
    await people.leave(people.ran.at(-1) as string);
  }
  expect(people.ran).toEqual(["p0", "p1", "p2", "job"]);

  const jobs = table();
  jobs.enter("b0", background);
  for (const n of [1, 2, 3, 4]) jobs.enter(`b${n}`, background);
  jobs.enter("person", person(1));
  await settled();
  await jobs.leave("b0");
  expect(jobs.ran).toEqual(["b0", "person"]);
  await jobs.leave("person");
  expect(jobs.ran).toEqual(["b0", "person", "b1"]);
  expect(people.most()).toBe(1);
  expect(jobs.most()).toBe(1);
});

it("takes the turn from a holder that runs nothing, or holds too long, only while others wait", async () => {
  const idle = table();
  idle.enter("holder", person(0));
  await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.holdMs * 2);
  expect(idle.expired).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);

  const working = table();
  working.enter("holder", person(0));
  await settled();
  working.turns.get("holder")?.busy(true);
  working.enter("job", background);
  await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.idleMs + 500);
  expect(working.expired).toEqual([]);
  working.turns.get("holder")?.busy(false);
  await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.idleMs - 500);
  expect(working.expired).toEqual([]);
  await vi.advanceTimersByTimeAsync(750);
  expect(working.expired[0]).toBe("holder");

  const long = table({ backgroundWaitMs: QUEUE_LIMITS.holdMs * 2 });
  long.enter("holder", person(0));
  await settled();
  long.turns.get("holder")?.busy(true);
  long.enter("job", background);
  await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.holdMs - 250);
  expect(long.expired).toEqual([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(long.expired[0]).toBe("holder");

  // The time counts for one job. A list of events, one job after the other, is never cut.
  const list = table({ backgroundWaitMs: QUEUE_LIMITS.holdMs * 4 });
  list.enter("holder", person(0));
  list.enter("job", background);
  await settled();
  for (let n = 0; n < 3; n++) {
    list.turns.get("holder")?.busy(true);
    await vi.advanceTimersByTimeAsync(QUEUE_LIMITS.holdMs - 500);
    list.turns.get("holder")?.busy(false);
  }
  expect(list.expired).toEqual([]);
});

it("ends every wait before the core gives up on the launcher", async () => {
  const { TARGET_DEADLINES } = await import("../src/plugin-runner/target-profile.ts");
  expect(QUEUE_LIMITS.personWaitMs).toBeLessThan(QUEUE_LIMITS.backgroundWaitMs);
  expect(QUEUE_LIMITS.backgroundWaitMs + 4_000).toBeLessThan(TARGET_DEADLINES.launcherChannelMs);
  // One job may use its whole time without losing the turn.
  expect(QUEUE_LIMITS.holdMs).toBeGreaterThan(TARGET_DEADLINES.launcherRunMs);
});

it("reads a closed ticket and still accepts a core that sends none", () => {
  const open = {
    type: "open",
    image: `sha256:${label(5)}`,
    store: "/fixture-store",
    limits: DEFAULT_LIMITS,
  };
  const read = (value: object) => launchRequest(Buffer.from(encode(value)));
  expect(read(open)).toEqual(open);
  for (const queue of [
    person(1),
    background,
    { ...background, plugin: label(3) },
    { ...person(1), waitMs: 1 },
    { ...background, waitMs: 60_000 },
  ])
    expect(read({ ...open, queue })).toEqual({ ...open, queue });
  for (const queue of [
    null,
    {},
    "person",
    { kind: "owner" },
    { kind: "person" },
    { kind: "person", caller: "marco@example.test" },
    { ...person(1), plugin: "com.example.workshop" },
    { ...background, priority: 1 },
    { ...background, waitMs: 0 },
    { ...background, waitMs: 60_001 },
    { ...background, waitMs: 1.5 },
    { ...background, waitMs: "9" },
  ])
    expect(() => read({ ...open, queue }), JSON.stringify(queue)).toThrow("invalid_launch_request");
  expect(() => read({ ...open, type: "check", queue: background })).toThrow(
    "invalid_launch_request",
  );
  expect(() => read({ ...open, extra: 1 })).toThrow("invalid_launch_request");
});
