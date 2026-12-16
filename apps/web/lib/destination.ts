// SPDX-License-Identifier: AGPL-3.0-only
// Where a person goes after signing in (slice S24): the page a notification
// email links to, when they opened that link signed out. The proxy keeps that
// path in a short-lived cookie as it sends them to sign in; sign-in, the
// second factor and the page of recovery codes take them there at the end,
// instead of the home page. Only a notification or confirmation page is kept, as a
// path on this app: anything else is never written and never followed, so
// the cookie cannot send anyone elsewhere. Pure, so each rule has a unit test.

// The public ID travels with the tab. Only its corresponding HttpOnly
// cookie carries the request, and only a full session can consume it.
export function connectionId(value: unknown) {
  return typeof value === "string" && /^[\w-]{16}$/.test(value) ? value : undefined;
}

export function connectionPath(id: string) {
  return `/oauth/continue/${id}`;
}

/** The cookie that holds the destination. */
export const DESTINATION_COOKIE = "weft-next";

/** How long the destination is kept: enough to sign in and pass the second factor. */
export const DESTINATION_MINUTES = 15;

const NOTIFICATION_PAGE =
  /^\/(?:notifications|confirm)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `value` when it is the path of one notification or confirmation, and undefined otherwise. */
export function signInDestination(value: unknown): string | undefined {
  return typeof value === "string" &&
    (NOTIFICATION_PAGE.test(value) || /^\/oauth\/continue\/[\w-]{16}$/.test(value))
    ? value
    : undefined;
}

/**
 * The Set-Cookie value that keeps `path` through sign-in, or undefined when
 * it is not a destination. `secure` when the app is served over https.
 */
export function destinationCookie(path: string, secure: boolean): string | undefined {
  const destination = signInDestination(path);
  if (destination === undefined) return undefined;
  return [
    `${DESTINATION_COOKIE}=${destination}`,
    "Path=/",
    `Max-Age=${DESTINATION_MINUTES * 60}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/** Where to go once signed in: the kept destination, or the home page. */
export function afterSignIn(kept: string | undefined): string {
  return signInDestination(kept) ?? "/";
}
