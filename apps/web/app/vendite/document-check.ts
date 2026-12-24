// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Asks the server again while a page holds a document, and calls `refused` for any answer
 * that is not a yes: a refusal, an ended session, an error or no answer in 20 seconds.
 * A plain request, one at a time: a server action would make the person's actions wait.
 */
export function watchDocument(quote: string, id: string, refused: () => void): () => void {
  let pending: AbortController | undefined;
  let stopped = false;
  const check = async () => {
    if (pending || stopped || document.visibilityState !== "visible") return;
    const request = new AbortController();
    pending = request;
    const late = setTimeout(() => request.abort(), 20000);
    const open = await fetch("/vendite/quotes/document", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: request.signal,
      body: JSON.stringify({ quote, id }),
    })
      .then(async (response) => response.ok && (await response.json()).open === true)
      .catch(() => false);
    clearTimeout(late);
    pending = undefined;
    if (!open && !stopped) refused();
  };
  const timer = setInterval(check, 15000);
  const events = ["focus", "online", "pageshow"] as const;
  for (const event of events) window.addEventListener(event, check);
  document.addEventListener("visibilitychange", check);
  return () => {
    stopped = true;
    pending?.abort();
    clearInterval(timer);
    for (const event of events) window.removeEventListener(event, check);
    document.removeEventListener("visibilitychange", check);
  };
}
