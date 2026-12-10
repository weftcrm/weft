// SPDX-License-Identifier: AGPL-3.0-only
// The trusted edge (the P2 trusted-edge rule, S12). On a server, people reach Weft
// through an edge proxy that terminates TLS, sets the client's address in
// x-weft-client-ip (overwriting any the client sent) and adds the edge's own
// secret in x-weft-edge-secret. The app answers only requests that carry that
// secret: one sent to the app's own address, bypassing the edge, is refused
// with 403 before anything else runs (proxy.ts for pages, route handlers and
// server actions; lib/auth.ts for the sign-in routes), so its
// x-weft-client-ip is never read.
//
// WEFT_EDGE_SECRET holds the secret, at least 32 characters, generated on the
// target and given to the edge and the app only. It must be set whenever
// WEFT_BASE_URL is an address other than this computer: without it the app
// serves nothing (503). On this computer (http://localhost or
// http://127.0.0.1), or with no WEFT_BASE_URL (sign-in not configured, so
// nobody holds a session), it may be left unset: there is no edge then, every
// request is answered, and x-weft-client-ip is not read at all (lib/auth.ts).
// The secret is never printed.
import { createHash, timingSafeEqual } from "node:crypto";

/** The header that carries the edge's secret. */
export const EDGE_HEADER = "x-weft-edge-secret";

/** Shortest edge secret accepted. */
export const MIN_EDGE_SECRET_LENGTH = 32;

/** The edge is not configured, or configured unsafely; the message names settings, never values. */
export class EdgeConfigError extends Error {
  constructor(problem: string) {
    super(`the edge is not configured: ${problem}`);
    this.name = "EdgeConfigError";
  }
}

/** Whether `url` (WEFT_BASE_URL) is the address of this computer. */
export function isLocalAddress(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

/**
 * Weft's own address, from WEFT_BASE_URL (`base`): its origin (scheme, host
 * and port, nothing else), or the problem that keeps it from being one. It must
 * use https, or http on this computer, and hold no user name or password.
 * Shared by sign-in (lib/auth.ts) and the sign-in redirect (proxy.ts). The
 * problem names the setting, never its value.
 */
export function readBaseURL(base: string | undefined): { origin: string } | { problem: string } {
  if (base === undefined || !URL.canParse(base)) {
    return { problem: "WEFT_BASE_URL must be the address of the app, such as https://..." };
  }
  const url = new URL(base);
  if (url.protocol !== "https:" && !(isLocalAddress(url) && url.protocol === "http:")) {
    return { problem: "WEFT_BASE_URL must use https, except on this computer" };
  }
  if (url.username !== "" || url.password !== "") {
    return { problem: "WEFT_BASE_URL must not hold a user name or a password" };
  }
  return { origin: url.origin };
}

/**
 * The secret the edge adds to every request, or undefined when this app has no
 * edge: WEFT_EDGE_SECRET is unset and WEFT_BASE_URL is unset or this computer.
 * Throws EdgeConfigError when the secret is too short, or missing for an
 * address elsewhere, or WEFT_BASE_URL cannot be read.
 */
export function edgeSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const secret = env.WEFT_EDGE_SECRET;
  if (secret !== undefined && secret !== "") {
    if (secret.length < MIN_EDGE_SECRET_LENGTH) {
      throw new EdgeConfigError(
        `WEFT_EDGE_SECRET must have at least ${MIN_EDGE_SECRET_LENGTH} characters`,
      );
    }
    return secret;
  }
  const base = env.WEFT_BASE_URL;
  if (base === undefined || base === "") return undefined;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new EdgeConfigError("WEFT_BASE_URL must be the address of the app, such as https://...");
  }
  if (isLocalAddress(url)) return undefined;
  throw new EdgeConfigError(
    "WEFT_EDGE_SECRET must be set when WEFT_BASE_URL is not this computer; the edge proxy sends it",
  );
}

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();

/**
 * Whether a request came through the edge: always when there is none
 * (`secret` undefined); otherwise when it carries the edge's secret, compared
 * in constant time.
 */
export function throughEdge(headers: Headers, secret: string | undefined): boolean {
  if (secret === undefined) return true;
  const sent = headers.get(EDGE_HEADER);
  return sent !== null && timingSafeEqual(digest(sent), digest(secret));
}

/** The answer to a request that bypassed the edge: 403, no body, never cached. */
export function edgeRefusal(): Response {
  return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
}
