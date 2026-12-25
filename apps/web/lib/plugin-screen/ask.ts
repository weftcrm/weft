// SPDX-License-Identifier: AGPL-3.0-only

/**
 * The one request of a page that lives in periods, as plain browser JavaScript. The page around
 * it has `period`, a number, and `stop`, the `AbortController` of the present period.
 */
export const ASK = `
// The answer carries the period of its question.
async function ask(url, body, patience) {
  const mine = period;
  let reply, code = 0;
  try {
    const response = await fetch(url, {
      method: "POST",
      cache: "no-store",
      redirect: "manual",
      headers: { "content-type": "application/json" },
      body,
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(patience)]),
    });
    code = response.status;
    if ((response.headers.get("content-type") || "").startsWith("application/json")) reply = await response.json();
  } catch {}
  return { mine, reply, code };
}`;
