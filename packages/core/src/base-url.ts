// SPDX-License-Identifier: AGPL-3.0-only
// The address of the app (WEFT_BASE_URL), read with the rule the app itself
// uses (apps/web/lib/edge.ts, readBaseURL): https, or http only on this
// computer (localhost or 127.0.0.1), no user name and no password; the
// answer is the origin and nothing else. The worker writes the links of its
// notification emails from it, so a link never points where the app would
// refuse to be. A web test compares the two rules on the same inputs.

/** The app's origin from `base`, or the problem that keeps it from being one. */
export function readAppOrigin(base: string | undefined): { origin: string } | { problem: string } {
  if (base === undefined || !URL.canParse(base)) {
    return { problem: "WEFT_BASE_URL must be the address of the app, such as https://..." };
  }
  const url = new URL(base);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    return { problem: "WEFT_BASE_URL must use https, except on this computer" };
  }
  if (url.username !== "" || url.password !== "") {
    return { problem: "WEFT_BASE_URL must not hold a user name or a password" };
  }
  return { origin: url.origin };
}
