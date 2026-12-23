// SPDX-License-Identifier: AGPL-3.0-only
// Browser-side steps of a personal AI sign-in, kept free of React so tests can
// drive them. A provider code stays in memory and in the POST body of the
// server action: never in an address, storage, a log or analytics.

/** The server's own rule for a pasted code (packages/core/src/ai/personal.ts). */
export function validCode(text: string) {
  const code = text.trim();
  return /^[!-~]{1,2048}$/.test(code) ? code : null;
}

type Clipboard = { readText?: () => Promise<string> } | undefined;

/** Call only inside a click handler: the clipboard is never read otherwise. */
export async function readPastedCode(
  clipboard: Clipboard,
): Promise<{ code: string } | { refused: true } | { invalid: true }> {
  if (!clipboard?.readText) return { refused: true };
  let text: string;
  try {
    text = await clipboard.readText();
  } catch {
    return { refused: true };
  }
  const code = validCode(text);
  return code ? { code } : { invalid: true };
}

/** Sends the first valid code only. Later pastes are ignored until reset. */
export function submitOnce(send: (code: string) => void) {
  let sent = false;
  return {
    offer(text: string) {
      const code = validCode(text);
      if (sent || !code) return false;
      sent = true;
      send(code);
      return true;
    },
    reset() {
      sent = false;
    },
  };
}

export const POLL_EVERY_MS = 3000;
export const POLL_LIMIT_MS = 15 * 60 * 1000;
/** Unanswered reads in a row before the card says the connection is not responding. */
export const TROUBLE_AFTER = 3;
export type PollEnd = "connected" | "ended" | "timeout" | "stopped";

/** The only answers that end a sign-in. "pending" keeps waiting; "retry", an
 * error status or no answer at all is a temporary fault and keeps asking. */
const ENDED = ["available", "expired", "unavailable"];

/** Asks for the status of one provider until it is final, the deadline passes or
 * the signal aborts. One request at a time: the next waits for the previous.
 * While the page is hidden it asks nothing; the deadline keeps running. */
export async function pollStatus({
  provider,
  signal,
  request,
  wait,
  visible = whenVisible,
  trouble = () => {},
  now = Date.now,
  every = POLL_EVERY_MS,
  limit = POLL_LIMIT_MS,
}: {
  provider: string;
  signal: AbortSignal;
  request: (body: string, signal: AbortSignal) => Promise<string | null>;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Resolves when the page is visible, the time is up or the signal aborts. */
  visible?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Called with true after TROUBLE_AFTER unanswered reads in a row, false once one answers. */
  trouble?: (on: boolean) => void;
  now?: () => number;
  every?: number;
  limit?: number;
}): Promise<PollEnd> {
  const start = now();
  const body = JSON.stringify({ provider });
  let missed = 0;
  while (!signal.aborted) {
    if (now() - start >= limit) return "timeout";
    await visible(limit - (now() - start), signal);
    if (signal.aborted) return "stopped";
    if (now() - start >= limit) return "timeout";
    let state: string | null = null;
    try {
      state = await request(body, signal);
    } catch {
      state = null;
    }
    if (signal.aborted) return "stopped";
    if (state === "connected") return "connected";
    if (state && ENDED.includes(state)) return "ended";
    if (state === "pending") {
      if (missed >= TROUBLE_AFTER) trouble(false);
      missed = 0;
    } else if (++missed === TROUBLE_AFTER) trouble(true);
    await wait(every, signal).catch(() => {});
  }
  return "stopped";
}

/** Resolves at once on a visible page, otherwise when it becomes visible again,
 * after `ms` or on abort, whichever comes first. */
export function whenVisible(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (typeof document === "undefined" || document.visibilityState !== "hidden" || signal.aborted)
      return resolve();
    const done = () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const check = () => {
      if (document.visibilityState !== "hidden") done();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    document.addEventListener("visibilitychange", check);
    signal.addEventListener("abort", done, { once: true });
  });
}

let previous: Promise<unknown> = Promise.resolve();

/** The fetch used by pollStatus in the browser. Requests from every card on the
 * page queue behind each other, so at most one is in flight. */
export function statusRequest(body: string, signal: AbortSignal) {
  const next = previous.then(() => (signal.aborted ? null : fetchStatus(body, signal)));
  previous = next.catch(() => {});
  return next;
}

async function fetchStatus(body: string, signal: AbortSignal) {
  const response = await fetch("/settings/ai/personal/status", {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: { "content-type": "application/json" },
    body,
    signal,
  });
  if (!response.ok) return null;
  const reply = (await response.json()) as { state?: unknown };
  return typeof reply.state === "string" ? reply.state : null;
}

export function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}
