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
export type PollEnd = "connected" | "ended" | "timeout" | "stopped";

/** Asks for the status of one provider until it is final, the deadline passes or
 * the signal aborts. One request at a time: the next waits for the previous. */
export async function pollStatus({
  provider,
  signal,
  request,
  wait,
  now = Date.now,
  every = POLL_EVERY_MS,
  limit = POLL_LIMIT_MS,
}: {
  provider: string;
  signal: AbortSignal;
  request: (body: string, signal: AbortSignal) => Promise<string | null>;
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  every?: number;
  limit?: number;
}): Promise<PollEnd> {
  const start = now();
  const body = JSON.stringify({ provider });
  while (!signal.aborted) {
    if (now() - start >= limit) return "timeout";
    let state: string | null = null;
    try {
      state = await request(body, signal);
    } catch {
      state = null;
    }
    if (signal.aborted) return "stopped";
    if (state === "connected") return "connected";
    if (state && state !== "pending") return "ended";
    await wait(every, signal).catch(() => {});
  }
  return "stopped";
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
