// SPDX-License-Identifier: AGPL-3.0-only
// Who may reach what, before any page, server action or sign-in route runs.
// Pure decisions, so every rule has a unit test; the proxy (proxy.ts) and the
// sign-in routes (lib/auth.ts) apply them.
//
// Three kinds of visitor:
// - anonymous: no valid session. The route gate (S12) is closed by default:
//   an anonymous visitor reaches only the public pages (PUBLIC_PATHS: the
//   home page, sign-in, the two password-reset pages, setup, the status
//   page and the supplier share page), with their forms and server actions, and may post sign-out. Any
//   other page is answered with the sign-in page (303), and any other post or
//   server action with 403.
// - restricted: signed in, but the session needs the second factor and has
//   not passed it. That is every session a password alone opens for a person
//   who enrolled the code of an authenticator app (S07), and for a person who
//   has not but whose role requires it (S11: the owner, a site manager, any
//   role the owner marks), such as the first owner after setup (S06). A
//   restricted session reaches the second-factor page, its three forms
//   (enrol, code of the app, recovery code) and sign-out, and nothing else:
//   every other page, every server action and every other sign-in route
//   answers 403.
// - full: the session passed the second factor when it was opened (enrolment,
//   or sign-in with a code), or it needs none: a password session of a person
//   who has not enrolled and whose roles do not require it (S11). Such a
//   person may still enrol, from the second-factor page.
//
// The database decides which, on every request that carries a session
// (weft.session_standing(), migration 0013), from the person's roles and
// whether they are active at that moment: a deactivated person's session is no
// session at all (anonymous), and a change of roles applies at the next
// request.
//
// Sign-in routes (/api/auth/...) are closed by default: a route or method that
// is not listed below answers 404, for everyone, known to Better Auth or not
// (OPTIONS included). The same list binds the app's own calls to Better Auth
// (internalAuthAccess), so code cannot reach a closed endpoint either.
//
// Pages and route handlers accept GET, HEAD and POST only; any other method,
// OPTIONS included, answers 405.

export type Visitor = "anonymous" | "restricted" | "full";

/**
 * The answer to a request: let it through, send the visitor to the sign-in
 * page (a page an anonymous visitor may not open), or refuse it with this
 * status.
 */
export type Access = "allow" | "sign-in" | 403 | 404 | 405;

/** The second-factor page: where a restricted session lands, to enrol or to type a code. */
export const ENROLMENT_PATH = "/two-factor";
/** The forms of the second-factor page: plain form POSTs, so a restricted session can send them. */
export const SECOND_FACTOR_FORMS = Object.freeze({
  enrol: `${ENROLMENT_PATH}/enrol`,
  verify: `${ENROLMENT_PATH}/verify`,
  recover: `${ENROLMENT_PATH}/recover`,
} as const);
/** The sign-out route of the app (a plain form posts here). */
export const SIGN_OUT_PATH = "/sign-out";
/** The sign-in page. */
export const SIGN_IN_PATH = "/sign-in";
/** The page that asks for a password reset link by email (S08). */
export const FORGOT_PASSWORD_PATH = "/forgot-password";
/** The page a reset link opens; the token is in the fragment, never sent to a server by the browser. */
export const RESET_PASSWORD_PATH = "/reset-password";
/** Settings: the language, and with a full session the password and the owner's part (S09). */
export const SETTINGS_PATH = "/settings";
/** The setup page, where the install code creates the first owner. */
export const SETUP_PATH = "/setup";
/** The status page (S01, S03). */
export const STATUS_PATH = "/stato";
/** Where Better Auth's routes are mounted. */
export const AUTH_BASE_PATH = "/api/auth";

/**
 * The pages an anonymous visitor may open, with their forms and server
 * actions (S12). Exact paths: anything else is closed to them. None holds
 * company data: the home page, signing in, asking for and using a reset link,
 * creating the first owner with the install code, the status page, and the
 * supplier share page with its preview and download.
 */
export const PUBLIC_PATHS: readonly string[] = Object.freeze([
  "/",
  SIGN_IN_PATH,
  FORGOT_PASSWORD_PATH,
  RESET_PASSWORD_PATH,
  SETUP_PATH,
  STATUS_PATH,
  "/files/s",
  "/files/s/preview",
  "/files/s/download",
]);

type Method = string;

const READ = ["GET", "HEAD"];

/** The sign-in routes that exist, by path under AUTH_BASE_PATH, with their methods. */
const AUTH_ROUTES: Readonly<Record<string, { methods: readonly Method[]; restricted: boolean }>> =
  Object.freeze({
    "/sign-in/email": { methods: ["POST"], restricted: false },
    "/sign-out": { methods: ["POST"], restricted: true },
    "/get-session": { methods: READ, restricted: false },
  });

/**
 * A request to a sign-in route: `path` is the part after AUTH_BASE_PATH, exactly
 * as it arrived. Anything not listed is 404; a listed route a restricted
 * session may not use is 403.
 */
export function authRouteAccess(method: Method, path: string, visitor: Visitor): Access {
  const route = Object.hasOwn(AUTH_ROUTES, path) ? AUTH_ROUTES[path] : undefined;
  if (route === undefined || !route.methods.includes(method.toUpperCase())) return 404;
  if (visitor === "restricted" && !route.restricted) return 403;
  return "allow";
}

/**
 * Weft's own second-factor endpoints (lib/auth.ts). They are server-only: no
 * HTTP route reaches them, only the app's own code, from the forms above.
 */
export const SECOND_FACTOR_ENDPOINTS = Object.freeze({
  enrol: "/weft/two-factor/enrol",
  verify: "/weft/two-factor/verify",
  recover: "/weft/two-factor/recover",
} as const);

const STEP_ENDPOINTS: readonly string[] = Object.values(SECOND_FACTOR_ENDPOINTS);

/**
 * A call to a Better Auth endpoint from the app's own code (auth.api.*), by the
 * endpoint's path. Only what lib/auth.ts uses: reading the session (the access
 * check itself, for every visitor), sign-in (not for a restricted session),
 * sign-out, and the second-factor steps: enrolment for a signed-in visitor
 * (restricted, or full without a second factor, who enrols by choice; the step
 * itself refuses a person who has one), the code of the app and a recovery
 * code only for a restricted session. Anything else is 404.
 */
export function internalAuthAccess(path: string, visitor: Visitor): Access {
  if (path === "/get-session" || path === "/sign-out") return "allow";
  if (path === "/sign-in/email") return visitor === "restricted" ? 403 : "allow";
  if (path === SECOND_FACTOR_ENDPOINTS.enrol) return visitor === "anonymous" ? 403 : "allow";
  if (STEP_ENDPOINTS.includes(path)) return visitor === "restricted" ? "allow" : 403;
  return 404;
}

/** Methods a page or route handler of the app answers. */
const APP_METHODS = ["GET", "HEAD", "POST"];

const RESTRICTED_POSTS: readonly string[] = [SIGN_OUT_PATH, ...Object.values(SECOND_FACTOR_FORMS)];

/**
 * A request to the app outside the sign-in routes: a page, a route handler or a
 * server action (`serverAction`, sent to the path of the page that holds it).
 * A full session reaches everything. An anonymous visitor reaches the public
 * pages, with their forms and server actions, and may post sign-out; any
 * other page sends them to sign in, and anything else is 403. A restricted
 * session may read the second-factor page and post its forms and sign-out,
 * and do nothing else; it sends no server action at all.
 */
export function appAccess(
  method: Method,
  path: string,
  serverAction: boolean,
  visitor: Visitor,
): Access {
  const verb = method.toUpperCase();
  if (!APP_METHODS.includes(verb)) return 405;
  if (visitor === "full") return "allow";
  if (visitor === "anonymous") {
    if (PUBLIC_PATHS.includes(path)) return "allow";
    if (path === SIGN_OUT_PATH && verb === "POST" && !serverAction) return "allow";
    return READ.includes(verb) && !serverAction ? "sign-in" : 403;
  }
  if (serverAction) return 403;
  if (path === ENROLMENT_PATH && READ.includes(verb)) return "allow";
  if (RESTRICTED_POSTS.includes(path) && verb === "POST") return "allow";
  return 403;
}

/** What a session is now, as the database decides it on every request (S11). */
export type Standing = "full" | "restricted";

/**
 * The kind of visitor a session makes: none is anonymous; otherwise what the
 * database said the session is now (`standing`).
 */
export function visitorOf(session: { standing: Standing } | null | undefined): Visitor {
  if (session === null || session === undefined) return "anonymous";
  return session.standing === "full" ? "full" : "restricted";
}

/**
 * Whether a form POST came from Weft's own origin. A concrete Origin must be
 * Weft's. An absent Origin, or the opaque origin a no-referrer page posts
 * (`null`), is accepted only when Fetch Metadata says the request is
 * same-origin: a page cannot set that header. Neither signal means refused.
 */
export function sameOrigin(headers: Headers, origin: string): boolean {
  const from = headers.get("origin");
  if (from !== null && from !== "null") return from === origin;
  return headers.get("sec-fetch-site") === "same-origin";
}
