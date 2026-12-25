// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Takes the private code of a link out of the address bar, and out of the address that the router
 * of Next.js remembers: at the next refresh the router writes its own address back. Call it in an
 * effect, after the code is read.
 */
export function clearFragment(): void {
  const { hash, pathname, search } = window.location;
  if (hash === "") return;
  const next = `${pathname}${search}`;
  // At once. The router does not listen to a call that passes its own state.
  window.history.replaceState(window.history.state, "", next);
  // It listens to a call without a state, but on a page that has just opened it starts to listen
  // only after the effects of the page.
  window.setTimeout(() => {
    const now = `${window.location.pathname}${window.location.search}`;
    if (now === next) window.history.replaceState(null, "", next);
  }, 0);
}
