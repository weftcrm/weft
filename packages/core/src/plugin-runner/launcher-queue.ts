// SPDX-License-Identifier: AGPL-3.0-only
import { RunnerError } from "./errors.ts";

/**
 * Who asks for the runner. The caller and the plugin are one-way labels made by the core:
 * the launcher only counts equal ones and never learns a name or an id.
 */
export interface QueueTicket {
  readonly kind: "person" | "background";
  readonly caller?: string;
  readonly plugin?: string;
  /** The longest wait that still leaves this caller time for its job. The limits stay above it. */
  readonly waitMs?: number;
}

export const QUEUE_LIMITS = Object.freeze({
  /** Waiting calls of each kind. The one that runs is not counted. */
  person: 8,
  background: 4,
  /** Waiting calls of one person, and of one plugin, of both kinds together. */
  perCaller: 3,
  perPlugin: 6,
  /** Longest wait. Both end before the core gives up on the launcher. */
  personWaitMs: 8_000,
  backgroundWaitMs: 15_000,
  /** People go first, but a waiting background job runs after this many of them. */
  peopleInARow: 3,
  /** While others wait, a holder that runs nothing, or one job for too long, loses its turn. */
  idleMs: 5_000,
  holdMs: 30_000,
});
export type QueueLimits = Readonly<Record<keyof typeof QUEUE_LIMITS, number>>;

interface Waiter extends QueueTicket {
  grant(): void;
}
interface Holder {
  /** The start of the turn, then of its last job: a list of events is never cut in the middle. */
  since: number;
  idleSince: number | undefined;
  readonly expire: () => void;
}
export interface Turn {
  /** The core started or finished a job under this turn. */
  busy(running: boolean): void;
  release(): void;
}

/** One turn at a time, first come first served inside a kind. Holds no request content. */
export class LauncherQueue {
  readonly #limits: QueueLimits;
  readonly #waiting: Waiter[] = [];
  #holder: Holder | undefined;
  #people = 0;
  #watch: ReturnType<typeof setInterval> | undefined;

  constructor(limits: QueueLimits = QUEUE_LIMITS) {
    this.#limits = limits;
  }

  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * Resolves when the caller may use the runner. Refuses with `runner_busy`, which can be
   * retried, when the queue is full or the wait is over. An aborted signal leaves the queue.
   */
  async enter(ticket: QueueTicket, signal: AbortSignal, expire: () => void): Promise<Turn> {
    if (signal.aborted) throw new RunnerError("stopped");
    if (this.#holder || this.#waiting.length > 0) {
      const count = (match: (other: QueueTicket) => boolean) => this.#waiting.filter(match).length;
      if (
        count(({ kind }) => kind === ticket.kind) >= this.#limits[ticket.kind] ||
        (ticket.caller !== undefined &&
          count(({ caller }) => caller === ticket.caller) >= this.#limits.perCaller) ||
        (ticket.plugin !== undefined &&
          count(({ plugin }) => plugin === ticket.plugin) >= this.#limits.perPlugin)
      )
        throw new RunnerError("runner_busy");
      await this.#wait(ticket, signal);
    } else this.#count(ticket);
    const holder: Holder = { since: Date.now(), idleSince: Date.now(), expire };
    this.#holder = holder;
    this.#schedule();
    return {
      busy: (running) => {
        holder.idleSince = running ? undefined : Date.now();
        if (running) holder.since = Date.now();
      },
      release: () => {
        if (this.#holder !== holder) return;
        this.#holder = undefined;
        this.#next();
      },
    };
  }

  #wait(ticket: QueueTicket, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const leave = (code: string) => {
        settle();
        const at = this.#waiting.indexOf(waiter);
        if (at >= 0) this.#waiting.splice(at, 1);
        this.#schedule();
        reject(new RunnerError(code));
      };
      const stopped = () => leave("stopped");
      const timer = setTimeout(
        () => leave("runner_busy"),
        Math.min(
          ticket.kind === "person" ? this.#limits.personWaitMs : this.#limits.backgroundWaitMs,
          ticket.waitMs ?? Number.POSITIVE_INFINITY,
        ),
      );
      const settle = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
      };
      const waiter: Waiter = {
        ...ticket,
        grant: () => {
          settle();
          resolve();
        },
      };
      signal.addEventListener("abort", stopped, { once: true });
      this.#waiting.push(waiter);
      this.#schedule();
    });
  }

  #count(ticket: QueueTicket) {
    this.#people = ticket.kind === "person" ? this.#people + 1 : 0;
  }

  #next() {
    const first = (kind: QueueTicket["kind"]) =>
      this.#waiting.findIndex((waiter) => waiter.kind === kind);
    const person = first("person");
    const background = first("background");
    const at =
      person < 0 || (background >= 0 && this.#people >= this.#limits.peopleInARow)
        ? background
        : person;
    const [waiter] = at < 0 ? [] : this.#waiting.splice(at, 1);
    if (waiter) {
      this.#count(waiter);
      // Reserve the turn now: a new caller must not pass between this grant and its start.
      this.#holder = { since: Date.now(), idleSince: Date.now(), expire: () => undefined };
      waiter.grant();
    }
    this.#schedule();
  }

  /** A holder is watched only while someone waits, so a quiet server has no timer. */
  #schedule() {
    if (this.#waiting.length === 0 || !this.#holder) {
      clearInterval(this.#watch);
      this.#watch = undefined;
      return;
    }
    this.#watch ??= setInterval(() => {
      const holder = this.#holder;
      const now = Date.now();
      if (
        holder &&
        (now - holder.since >= this.#limits.holdMs ||
          (holder.idleSince !== undefined && now - holder.idleSince >= this.#limits.idleMs))
      )
        holder.expire();
    }, 250);
    this.#watch.unref?.();
  }
}
