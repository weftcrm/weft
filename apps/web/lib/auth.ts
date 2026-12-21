// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in: Better Auth 1.7.31 with email and password, on PostgreSQL only (no
// Redis), in the weft_auth schema (migration 0005), through the app's checked
// weft_runtime pool.
//
// - Sign-up is closed: people are created by Weft's own actions (the first
//   owner on the setup page), never by Better Auth.
// - The second factor (S07) is Weft's own (@weft/core, two-factor.ts), not
//   Better Auth's two-factor plugin: enrolment, the code of an authenticator
//   app and recovery codes are actions of the registry, and each step opens a
//   new session that passed the second factor and closes the one before, in the
//   same transaction. Better Auth reads that mark (secondFactorAt) with the
//   session and signs the cookie of the new session. The three steps are
//   server-only endpoints, reached from the forms of the second-factor page.
// - Every sign-in route is closed unless lib/access.ts lists it (404), and a
//   restricted session reaches only sign-out (403 for the rest). The check runs
//   on every HTTP request before Better Auth routes it, and again on every call
//   of an endpoint, from HTTP or from the app's own code (auth.api.*), with the
//   rules for internal calls in lib/access.ts.
// - The instance is private to this module. The app gets only what it needs:
//   the HTTP handler, the session of a request, sign-in with a password and
//   sign-out (the functions exported below).
// - The client address is read only from x-weft-client-ip, which the trusted
//   edge proxy sets, and only when there is an edge (the P2 trusted-edge rule, S12,
//   lib/edge.ts): every sign-in route first refuses a request that bypassed
//   it. Without an edge (on this computer) the address is not read at all.
// - Telemetry is off, and refused at start if the environment would turn it
//   on; the session is read from the database on every request (no cookie
//   cache), so a closed session stops at once.
// - Better Auth logs through lib/log.ts: no message text, no error details.
//   The HTTP handler also catches better-call's own `# SERVER_ERROR:` line
//   (1.4.9) and writes it through that same filter.
// - Every session carries the credential version of its person (S08, migration
//   0008), which a password reset raises. The hook before every sign-in call
//   reads the version of the address typed, before Better Auth checks the
//   password, and the session Better Auth then opens carries that version; the
//   database refuses it when a reset committed in between, so the old password
//   never opens a session after the reset. Better Auth opens no other session
//   (the hook refuses it): the second-factor steps open theirs in the core,
//   copying the version.
// - Lockout (S09, @weft/core lockout.ts): the hook after every sign-in call
//   records every sign-in refused with the answer of a wrong address or
//   password, for any address (the core counts it for the account with that
//   address, or for nobody, with the same work). The hook before the call reads,
//   with the credential version and in the same query, whether the account is
//   locked; the hook that opens the session then refuses it with the same
//   answer as a wrong password, so the form never tells that the password was
//   right, and a locked account takes one path whatever the password typed. The
//   database refuses that session too (a trigger, LOCKED_SQLSTATE), for a lock
//   that commits in between; the pool Better Auth writes through turns that
//   refusal into the same answer (lockAwarePool). The trigger also resets the
//   count when a password opens a session. A store that cannot be read refuses
//   the sign-in.
// - Deactivation and the required second factor (S11): a deactivated person is
//   read as a locked account, so sign-in takes the same path and opens no
//   session (the database refuses one too, with LOCKED_SQLSTATE); their refused
//   sign-ins are counted for nobody, so they are never locked or mailed. On
//   every request that carries a session, the database says what the session
//   is now (weft.session_standing(), @weft/core standing.ts): full, restricted
//   to the second factor, or no session (expired, older credentials, a
//   deactivated person), from the person's roles at that moment. That answer,
//   not Better Auth's, makes the visitor (lib/access.ts).
//
// Configuration comes from the environment and is never printed:
// WEFT_AUTH_SECRET (at least 32 characters, generated on the target) and
// WEFT_BASE_URL (the address people use, for example https://weft.example).

import {
  AUTH_SCHEMA,
  type CredentialHolder,
  changeLockoutSettings,
  changePassword,
  credentialVersionOf,
  type EnrolmentOffer,
  type EnrolmentResult,
  enrolTwoFactor,
  isCompanyOwner,
  isImportedPasswordHash,
  isNativeScryptHash,
  LOCKED_SQLSTATE,
  type LockedAccount,
  type LockoutSettings,
  lockedAccounts,
  lockoutSettingsFor,
  offerEnrolment,
  type PasswordChangeResult,
  type PersonActor,
  readTwoFactorState,
  recordSignInFailure,
  reopenEnrolment,
  type Standing,
  type StepResult,
  sessionStanding,
  type TwoFactorState,
  twoFactorKeys,
  unlockAccount,
  upgradeImportedPassword,
  useRecoveryCode,
  verifyImportedPasswordHash,
  verifyTotpCode,
} from "@weft/core";
import { BASE_ERROR_CODES, type BetterAuthPlugin, betterAuth } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { nextCookies } from "better-auth/next-js";
import { parseCookies } from "better-call";
import { PostgresDialect } from "kysely";
import type pg from "pg";
import { z } from "zod";
import {
  type Access,
  AUTH_BASE_PATH,
  authRouteAccess,
  internalAuthAccess,
  SECOND_FACTOR_ENDPOINTS,
  visitorOf,
} from "./access";
import { instanceCompanyId } from "./company";
import { businessPool, runtimePool } from "./database";
import { edgeRefusal, edgeSecret, readBaseURL, throughEdge } from "./edge";
import { betterAuthLog, duringAuthRequest } from "./log";
import { PASSWORD_LENGTH } from "./password";

/** The only header the client address is read from. The edge overwrites it on every request. */
export const CLIENT_IP_HEADER = "x-weft-client-ip";

/** Shortest secret accepted. */
export const MIN_SECRET_LENGTH = 32;

/** Sign-in is not configured, or configured unsafely; the message names settings, never values. */
export class AuthConfigError extends Error {
  constructor(problem: string) {
    super(`sign-in is not configured: ${problem}`);
    this.name = "AuthConfigError";
  }
}

export interface AuthSettings {
  secret: string;
  baseURL: string;
}

/** Environment variables that turn Better Auth's telemetry on whatever the options say. */
export const TELEMETRY_VARIABLES = [
  "BETTER_AUTH_TELEMETRY",
  "BETTER_AUTH_TELEMETRY_DEBUG",
] as const;

/** Whether Better Auth reads `value` as on: set, and neither "0" nor "false" (its own rule). */
function switchedOn(value: string | undefined): boolean {
  return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
}

/** The settings from the environment, or AuthConfigError naming what is missing. */
export function authSettings(env: NodeJS.ProcessEnv = process.env): AuthSettings {
  for (const name of TELEMETRY_VARIABLES) {
    if (switchedOn(env[name])) {
      throw new AuthConfigError(`${name} would turn telemetry on; Weft keeps it off, so unset it`);
    }
  }
  const secret = env.WEFT_AUTH_SECRET;
  if (secret === undefined || secret.length < MIN_SECRET_LENGTH) {
    throw new AuthConfigError(
      `WEFT_AUTH_SECRET must be set, with at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
  const base = readBaseURL(env.WEFT_BASE_URL);
  if ("problem" in base) throw new AuthConfigError(base.problem);
  return { secret, baseURL: base.origin };
}

/** The answer of a second-factor step: "ok", or why it was refused (StepResult of @weft/core). */
export type StepOutcome = "ok" | Extract<StepResult, { ok: false }>["reason"];

/**
 * What a step endpoint answers. Only a successful enrolment carries the
 * recovery codes, in clear, for the one page that shows them.
 */
export interface StepAnswer {
  outcome: StepOutcome;
  recoveryCodes?: readonly string[];
}

/** A session as a step reads it: Better Auth's session and person, and what it is now. */
interface StepSession {
  session: { id: string; token: string; userId: string };
  user: { twoFactorEnabled?: boolean | null | undefined };
  standing: Standing;
}

/** The company of this instance, or AuthConfigError: a step cannot be recorded without it. */
function companyOf(): string {
  const company = instanceCompanyId();
  if (company === undefined)
    throw new AuthConfigError("WEFT_COMPANY_ID must be the company's uuid");
  return company;
}

/**
 * Weft's second-factor steps as Better Auth endpoints. They are server-only (no
 * HTTP route reaches them) and need a session that has not passed the second
 * factor: the code of the app and a recovery code a restricted one, enrolment a
 * restricted one or a full one of a person who has not enrolled (S11: their
 * roles do not require it, and they enrol by choice). What the session is comes
 * from the database, now. The core decides and records the step. On success the cookie of the
 * new session replaces the old one, which the step closed. The new session
 * keeps the expiry of the old one (the core copies it), and its cookie follows
 * the sign-in's choice: Better Auth reads the "don't remember" cookie of the
 * request, so a sign-in that asked not to be remembered keeps a cookie that
 * ends with the browser. Enrolment also answers with the recovery codes it
 * made, the only time they exist in clear.
 *
 * The session of a step is read by `read`, the guarded reader (sessionOf):
 * Better Auth checks the signed cookie and reads the session without extending
 * it, then the database says what it is now. Better Auth's session middleware
 * would extend a session due for refresh before that check, a write the
 * refusal of a revoked session cannot undo, and a step would copy the extended
 * expiry into the new session.
 */
function secondFactorSteps(
  pool: pg.Pool,
  settings: AuthSettings,
  read: (headers: Headers) => Promise<StepSession | null>,
) {
  const keys = twoFactorKeys(settings.secret);
  const body = z.object({ code: z.string().max(100), ticket: z.string().max(4096).optional() });
  const step = <Path extends string>(
    path: Path,
    allowed: (standing: Standing, enrolled: boolean) => boolean,
    run: (
      session: { id: string; token: string; userId: string },
      form: z.infer<typeof body>,
    ) => Promise<StepResult | EnrolmentResult>,
  ) =>
    createAuthEndpoint(
      path,
      { method: "POST", body, metadata: { SERVER_ONLY: true } },
      async (ctx): Promise<StepAnswer> => {
        const found = ctx.headers === undefined ? null : await read(ctx.headers);
        if (found === null || !allowed(found.standing, found.user.twoFactorEnabled === true)) {
          return ctx.json({ outcome: "refused" });
        }
        const result = await run(found.session, ctx.body);
        if (!result.ok) return ctx.json({ outcome: result.reason });
        const opened = await ctx.context.internalAdapter.findSession(result.sessionToken);
        if (opened === null) throw new Error("the new session cannot be read back");
        await setSessionCookie(ctx, opened);
        return ctx.json(
          "recoveryCodes" in result
            ? { outcome: "ok", recoveryCodes: result.recoveryCodes }
            : { outcome: "ok" },
        );
      },
    );
  return {
    weftEnrolTwoFactor: step(
      SECOND_FACTOR_ENDPOINTS.enrol,
      (standing, enrolled) => standing === "restricted" || !enrolled,
      (session, form) =>
        enrolTwoFactor(pool, companyOf(), keys, {
          userId: session.userId,
          sessionId: session.id,
          sessionToken: session.token,
          ticket: form.ticket,
          code: form.code,
        }),
    ),
    weftVerifyTwoFactor: step(
      SECOND_FACTOR_ENDPOINTS.verify,
      (standing) => standing === "restricted",
      (session, form) =>
        verifyTotpCode(pool, companyOf(), keys, {
          userId: session.userId,
          sessionToken: session.token,
          code: form.code,
        }),
    ),
    weftRecoverTwoFactor: step(
      SECOND_FACTOR_ENDPOINTS.recover,
      (standing) => standing === "restricted",
      (session, form) =>
        useRecoveryCode(pool, companyOf(), {
          userId: session.userId,
          sessionToken: session.token,
          code: form.code,
        }),
    ),
  };
}

/** The code Better Auth answers a wrong address or password with. */
const WRONG_PASSWORD = BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD.code;

/** Longest address read for a sign-in (RFC 5321 allows 254; anything longer has no person). */
const MAX_EMAIL_LENGTH = 320;

/**
 * Constant minimum duration (ms) for refused password sign-ins so an imported
 * bcrypt hash (cost 04..12) cannot be distinguished from an unknown address or
 * a native scrypt account by response timing (S64).
 */
export const SIGN_IN_FAILURE_FLOOR_MS = 500;

/**
 * What the hook before each sign-in call read, by the call's own context
 * object: Better Auth makes one for every endpoint call and hands the same
 * object to the hooks before and after the call and to the database hooks
 * inside it. Weakly held, so it goes with the call. `email` is the address
 * typed (undefined when it is not a string or too long), `holder` the person
 * with that address and a password, with the credential version and whether
 * the account is locked, read before Better Auth checks the password
 * (undefined when there is none).
 */
const signInCalls = new WeakMap<
  object,
  {
    email: string | undefined;
    password: string | undefined;
    holder: CredentialHolder | undefined;
    startedAt: number;
    stale?: boolean;
  }
>();

/** The answer of a wrong address or password, which a locked account gets too. */
const wrongPassword = () =>
  APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD);

/**
 * `pool` as Better Auth writes through it: when the database refuses a session
 * because the account is locked (LOCKED_SQLSTATE: a lock that committed after
 * the hook before the call read the account), the query fails with the answer
 * of a wrong password instead, so the API and the form answer it as they
 * answer an account that was locked already, and the hook after the call
 * records the refusal. Every other query and error is the pool's own.
 */
export function lockAwarePool(pool: pg.Pool): pg.Pool {
  const refuseLocked = (error: unknown): never => {
    if ((error as { code?: unknown } | null)?.code === LOCKED_SQLSTATE) throw wrongPassword();
    throw error;
  };
  const passThrough = <T extends object>(target: T, property: string | symbol) => {
    const value: unknown = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const lockAware = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, property) {
        if (property !== "query") return passThrough(target, property);
        return (...args: unknown[]) => {
          const result: unknown = (target.query as (...a: unknown[]) => unknown)(...args);
          return result instanceof Promise ? result.catch(refuseLocked) : result;
        };
      },
    });
  // While Better Auth holds a connection the pool listens to it no more: a
  // connection the server ends then (a restart, a terminated backend) would
  // throw its error as an uncaught exception and stop the process. The error
  // is kept here instead, the query in flight fails with it, and the release
  // hands it to the pool, which discards the connection.
  const held = async (target: pg.Pool): Promise<pg.PoolClient> => {
    const client = await target.connect();
    let failed: Error | undefined;
    const onError = (error: Error) => {
      failed ??= error;
    };
    client.on("error", onError);
    const release = client.release.bind(client);
    client.release = (error?: Error | boolean) => {
      client.removeListener("error", onError);
      return release(error ?? failed);
    };
    return client;
  };
  return new Proxy(pool, {
    get(target, property) {
      if (property !== "connect") return passThrough(target, property);
      return async () => lockAware(await held(target));
    },
  });
}

/**
 * A Better Auth instance for `pool`, with Weft's rules. The app never holds it:
 * it uses the functions below. Exported for tests, which check that the rules
 * bind every endpoint call.
 */
/** The edge's secret, or undefined without an edge or while it is not configured (refused per request). */
function edgeOrNone(): string | undefined {
  try {
    return edgeSecret();
  } catch {
    return undefined;
  }
}

/**
 * The Better Auth instance of the app. `edge` is the edge's secret when there
 * is one (lib/edge.ts): only then is the client address read, from
 * x-weft-client-ip.
 */
export function createAuth(
  pool: pg.Pool,
  settings: AuthSettings,
  edge: string | undefined = edgeOrNone(),
) {
  /** The visitor of a call, read without the access rules (the session reader is internal). */
  const visitorFor = async (headers: Headers | undefined) =>
    headers === undefined ? "anonymous" : visitorOf(await sessionOf(instance, pool, headers));
  /** The session of a second-factor step, by the same guarded reader. */
  const readStep = (headers: Headers): Promise<StepSession | null> =>
    sessionOf(instance, pool, headers);

  const instance = betterAuth({
    appName: "Weft",
    baseURL: settings.baseURL,
    basePath: AUTH_BASE_PATH,
    secret: settings.secret,
    trustedOrigins: [settings.baseURL],
    telemetry: { enabled: false },
    logger: { level: "warn", log: betterAuthLog },
    database: {
      dialect: new PostgresDialect({ pool: lockAwarePool(pool) }),
      type: "postgres",
      schemaName: AUTH_SCHEMA,
      transaction: true,
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      autoSignIn: false,
      minPasswordLength: PASSWORD_LENGTH.min,
      maxPasswordLength: PASSWORD_LENGTH.max,
      password: {
        hash: hashPassword,
        verify: async ({ hash, password }) => {
          if (isImportedPasswordHash(hash)) {
            return verifyImportedPasswordHash(password, hash);
          }
          if (!isNativeScryptHash(hash)) {
            return false;
          }
          return verifyPassword({ hash, password });
        },
      },
    },
    user: {
      modelName: "users",
      fields: {
        emailVerified: "email_verified",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      additionalFields: {
        // Set by enrolment (S07); until then every session is restricted.
        twoFactorEnabled: {
          type: "boolean",
          required: false,
          defaultValue: false,
          input: false,
          fieldName: "two_factor_enabled",
        },
      },
    },
    session: {
      modelName: "sessions",
      fields: {
        userId: "user_id",
        expiresAt: "expires_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      cookieCache: { enabled: false },
      additionalFields: {
        // Set only when a second-factor step opens the session (S07); the
        // database refuses it otherwise, and refuses any later change.
        secondFactorAt: {
          type: "date",
          required: false,
          input: false,
          fieldName: "second_factor_at",
        },
        // The person's credential version when the session opened (S08). Set
        // only by the hook below; the database refuses any other.
        credentialVersion: {
          type: "number",
          required: false,
          input: false,
          fieldName: "credential_version",
        },
      },
    },
    account: {
      modelName: "accounts",
      fields: {
        userId: "user_id",
        accountId: "account_id",
        providerId: "provider_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      accountLinking: { enabled: false },
    },
    verification: {
      // Unused while its routes are closed; Better Auth checks the table exists.
      modelName: "verifications",
      fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
    },
    advanced: {
      cookiePrefix: "weft",
      database: { generateId: "uuid" },
      // Only the edge sets the client address; without one nothing is read
      // (not even Better Auth's default, x-forwarded-for).
      ipAddress:
        edge === undefined ? { disableIpTracking: true } : { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    databaseHooks: {
      session: {
        create: {
          // A session opens only inside a sign-in that read the version of the
          // same person first; anything else opens none.
          async before(session, call) {
            const callState = call === null ? undefined : signInCalls.get(call.context);
            const holder = callState?.holder;
            if (holder === undefined || holder.userId !== session.userId) return false;
            // A locked account (S09), as the hook before the call read it: the
            // answer of a wrong password, with no further query.
            if (holder.locked) throw wrongPassword();
            // S64: Atomically upgrade a recognized imported bcrypt hash to
            // native Better Auth scrypt on first valid sign-in. Concurrent
            // sign-ins serialize under FOR UPDATE; a racing password reset
            // bumps credential_version so upgrade returns "stale" and reset
            // prevails.
            if (
              holder.hasImportedPassword &&
              typeof holder.importedHashSha256 === "string" &&
              typeof callState?.password === "string"
            ) {
              const newHash = await hashPassword(callState.password);
              const outcome = await upgradeImportedPassword(pool, {
                userId: holder.userId,
                expectedVersion: holder.credentialVersion,
                expectedHashSha256: holder.importedHashSha256,
                newHash,
              });
              if (outcome === "stale") callState.stale = true;
              if (outcome !== "upgraded" && outcome !== "already_upgraded") {
                throw wrongPassword();
              }
            }
            return { data: { credentialVersion: holder.credentialVersion } };
          },
        },
      },
    },
    hooks: {
      // Every endpoint call, from the router or from auth.api.*, before it runs.
      before: createAuthMiddleware(async (ctx) => {
        const path = ctx.path ?? "";
        const request = ctx.request;
        let access: Access;
        if (request === undefined) {
          // A call from the app's own code: only the endpoints the facade uses.
          // Reading the session and signing out need no visitor (the session
          // reader is how the visitor is found); the rest depend on it.
          access = internalAuthAccess(path, "anonymous");
          if (access !== 404 && path !== "/get-session" && path !== "/sign-out") {
            access = internalAuthAccess(path, await visitorFor(ctx.headers));
          }
        } else {
          access = authRouteAccess(request.method, path, "anonymous");
          if (access === "allow") {
            access = authRouteAccess(request.method, path, await visitorFor(ctx.headers));
          }
        }
        if (access !== "allow") throw new APIError(access === 403 ? "FORBIDDEN" : "NOT_FOUND");
        if (path === "/sign-in/email") {
          // The credential version and the lock, before the password is checked
          // (S08, S09): one query for every address.
          const startedAt = performance.now();
          const body = ctx.body as { email?: unknown; password?: unknown } | undefined;
          const typed: unknown = body?.email;
          const email =
            typeof typed === "string" && typed.length <= MAX_EMAIL_LENGTH ? typed : undefined;
          const password = typeof body?.password === "string" ? body.password : undefined;
          signInCalls.set(ctx.context, {
            email,
            password,
            holder: email === undefined ? undefined : await credentialVersionOf(pool, email),
            startedAt,
          });
        }
      }),
      // Every endpoint call, after it ran: a sign-in refused with the answer of
      // a wrong address or password is recorded, whatever the address (S09).
      // The core counts it towards the lock of the person the hook before the
      // call read, while they still have that address and that generation of
      // credentials, or for nobody, with the same work; a refusal because
      // the account is locked is recorded the same way and counts nothing.
      // When it cannot be recorded this throws: the sign-in answers
      // "unavailable".
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-in/email") return;
        const read = signInCalls.get(ctx.context);
        if (read !== undefined) read.password = undefined;
        const returned: unknown = ctx.context.returned;
        if (read?.email === undefined || !isAPIError(returned)) return;
        if ((returned.body as { code?: unknown } | undefined)?.code !== WRONG_PASSWORD) return;
        // A deactivated person's refusal counts for nobody (S11): never locked or mailed.
        const holder = read.stale || read.holder?.deactivated === true ? undefined : read.holder;
        await recordSignInFailure(pool, companyOf(), read.email, holder);
        // Pad refused sign-ins to a constant floor so imported bcrypt hashes
        // (cost 04..12) cannot be distinguished from unknown addresses or
        // native scrypt accounts by response timing (S64).
        const remaining = SIGN_IN_FAILURE_FLOOR_MS - (performance.now() - read.startedAt);
        if (remaining > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.ceil(remaining)));
        }
      }),
    },
    plugins: [
      {
        id: "weft-second-factor",
        endpoints: secondFactorSteps(pool, settings, readStep),
      } satisfies BetterAuthPlugin,
      {
        // Default deny for HTTP, before Better Auth routes the request: also
        // paths and methods no endpoint has.
        id: "weft-access",
        async onRequest(request: Request): Promise<{ response: Response } | undefined> {
          // A request that bypassed the edge never gets here (authIngress, before
          // Better Auth runs); this checks it again for any other caller (S12).
          let secret: string | undefined;
          try {
            secret = edgeSecret();
          } catch {
            return {
              response: Response.json(
                { code: "UNAVAILABLE" },
                { status: 503, headers: { "cache-control": "no-store" } },
              ),
            };
          }
          if (!throughEdge(request.headers, secret)) return { response: edgeRefusal() };
          const url = new URL(request.url);
          const path = url.pathname.startsWith(`${AUTH_BASE_PATH}/`)
            ? url.pathname.slice(AUTH_BASE_PATH.length)
            : "";
          let access = authRouteAccess(request.method, path, "anonymous");
          if (access === "allow" && path === "/get-session") {
            // The session route answers from Weft's own reader, for every
            // visitor (S11): the signed cookie read by Better Auth without
            // extending the session, then what the database says the session
            // is now. Better Auth's own route would read the row again after
            // that check, and may extend it, without asking the database: a
            // change that closes the session can commit in between, and can
            // leave its row (migration 0013). So a session does not slide
            // here, as it slides on no page (sessionOf).
            return {
              response: sessionRouteAnswer(await sessionOf(instance, pool, request.headers)),
            };
          }
          if (access === "allow") {
            access = authRouteAccess(request.method, path, await visitorFor(request.headers));
          }
          if (access === "allow") return;
          return { response: authRefusal(access === 403 ? 403 : 404) };
        },
      },
      // Last, so it sets the cookies of every other plugin's responses.
      nextCookies(),
    ],
  });
  const serveRequest = instance.handler.bind(instance);
  const serve = (request: Request) => duringAuthRequest(() => serveRequest(request));
  return Object.assign(instance, { handler: serve, fetch: serve });
}

type Auth = ReturnType<typeof createAuth>;

/**
 * Whether the Cookie header holds the session cookie, read the way Better Auth
 * reads it: better-call's parser (the one its getSession uses, at the version
 * Better Auth depends on) and the cookie name of the instance's configuration
 * (`weft.session_token`, or `__Secure-weft.session_token` over https). Other
 * cookies, such as the language, never make a request ask the database.
 */
async function carriesSessionCookie(instance: Auth, headers: Headers): Promise<boolean> {
  const cookie = headers.get("cookie");
  if (cookie === null) return false;
  const { authCookies } = await instance.$context;
  return (parseCookies(cookie).get(authCookies.sessionToken.name) ?? "") !== "";
}

/**
 * The session of a request, by Better Auth, without extending it, with what
 * the database says it is now (`standing`, S11); null at no cost when the
 * request carries no session cookie, and null when the database says it is no
 * session (expired, older credentials, a deactivated person). Throws when the
 * session cookie is there but the session cannot be checked (the caller fails
 * closed).
 */
async function sessionOf(instance: Auth, pool: pg.Pool, headers: Headers) {
  if (!(await carriesSessionCookie(instance, headers))) return null;
  const found = await instance.api.getSession({ headers, query: { disableRefresh: true } });
  if (found === null) return null;
  const standing = await sessionStanding(pool, companyOf(), found.session.token);
  return standing === null ? null : { ...found, standing };
}

/** The answer of the session route to a visitor with no session: null, never cached. */
function noSession(): Response {
  return Response.json(null, { headers: { "cache-control": "no-store" } });
}

/**
 * The answer of the session route to what the guarded reader found: JSON null
 * for no session, 403 for a restricted one, and for a full one Better Auth's
 * session and person, as its own route answers them; never cached.
 */
function sessionRouteAnswer(
  found: { session: unknown; user: unknown; standing: Standing } | null,
): Response {
  if (found === null) return noSession();
  const { standing, ...answer } = found;
  if (standing !== "full") return authRefusal(403);
  return Response.json(answer, { headers: { "cache-control": "no-store" } });
}

/** The answer to a refused sign-in route: 404 or 403, never cached. */
export function authRefusal(status: 403 | 404): Response {
  return Response.json(
    { code: status === 403 ? "FORBIDDEN" : "NOT_FOUND" },
    { status, headers: { "cache-control": "no-store" } },
  );
}

const holder = globalThis as typeof globalThis & {
  weftAuth?: {
    pool: pg.Pool;
    secret: string;
    baseURL: string;
    edge: string | undefined;
    auth: Auth;
  };
};

/**
 * The app's Better Auth instance, on the current runtime pool and settings.
 * Throws AuthConfigError when the database or the settings are missing:
 * sign-in then fails closed.
 */
function auth(): Auth {
  const pool = runtimePool();
  if (pool === undefined) throw new AuthConfigError("WEFT_DATABASE_URL is not set");
  const settings = authSettings();
  const edge = edgeOrNone();
  const held = holder.weftAuth;
  if (
    held?.pool !== pool ||
    held.secret !== settings.secret ||
    held.baseURL !== settings.baseURL ||
    held.edge !== edge
  ) {
    holder.weftAuth = { pool, ...settings, edge, auth: createAuth(pool, settings, edge) };
  }
  return (holder.weftAuth as { auth: Auth }).auth;
}

/**
 * Checks that sign-in can work before anything is written that needs it: the
 * settings, the database connection and the tables Better Auth checks at start.
 * Throws AuthConfigError, or the database's error.
 */
export async function assertAuthReady(): Promise<void> {
  const context = await auth().$context;
  await context.checkSchema?.();
}

/** The pool of the app, or AuthConfigError. */
function authPool(): pg.Pool {
  const pool = runtimePool();
  if (pool === undefined) throw new AuthConfigError("WEFT_DATABASE_URL is not set");
  return pool;
}

/**
 * The edge check of the sign-in routes, before Better Auth does any work (the
 * P2 trusted-edge rule, S12). Better Auth checks its tables and counts the request
 * against the rate limit of its client address (x-weft-client-ip) before any
 * plugin runs, so a request that bypassed the edge must never reach it: it
 * would spend the budget of the address it names, or get a 429 in place of the
 * refusal. The refusal (403) of a request that bypassed the edge, or undefined
 * for one that came through it; throws EdgeConfigError while the edge is not
 * configured (the route answers 503).
 */
export function authIngress(request: Request): Response | undefined {
  return throughEdge(request.headers, edgeSecret()) ? undefined : edgeRefusal();
}

/** Better Auth's routes (app/api/auth), once the request passed the edge. */
export async function handleAuthRequest(request: Request): Promise<Response> {
  const refused = authIngress(request);
  if (refused !== undefined) return refused;
  return auth().handler(request);
}

/**
 * Whether a Cookie header could carry a Weft session cookie, whatever parser
 * reads it: true whenever the text "session_token" appears in it, in any case.
 * Used only when sign-in is not configured, to fail closed.
 */
function mayCarrySession(headers: Headers): boolean {
  return (headers.get("cookie") ?? "").toLowerCase().includes("session_token");
}

/**
 * The session of a request, read by Better Auth itself (its cookie parser, the
 * cookie name of its configuration), without extending it. A request without
 * the session cookie (no cookies, or only others such as the language) has no
 * session and costs nothing: it never asks the database, so it stays anonymous
 * while the database is down. A request with the session cookie is checked,
 * and throws when it cannot be (the caller fails closed). When sign-in is not
 * configured, a request whose cookies may hold a session throws
 * AuthConfigError; any other request is anonymous.
 */
export async function readSessionFrom(headers: Headers) {
  if (!headers.has("cookie")) return null;
  let instance: Auth;
  try {
    instance = auth();
  } catch (error) {
    if (error instanceof AuthConfigError && !mayCarrySession(headers)) return null;
    throw error;
  }
  return sessionOf(instance, authPool(), headers);
}

/**
 * Signs in with email and password for the request with `headers`; the session
 * cookie reaches the browser through Next.js (nextCookies). Refused (403) to a
 * request that already holds a restricted session. The session it opens has not
 * passed the second factor: it is restricted when the person enrolled one, or a
 * role of theirs requires it (S11), and the person enrols, or types a code,
 * next; otherwise it is full. Returns what the database says it is.
 */
export async function signInWithPassword(
  credentials: { email: string; password: string },
  headers: Headers,
): Promise<{ standing: Standing | null }> {
  const result = await auth().api.signInEmail({ body: credentials, headers });
  return { standing: await sessionStanding(authPool(), companyOf(), result.token) };
}

/**
 * An enrolment offer for the restricted session `session` (a secret, sealed in
 * a ticket for the form), shown by the second-factor page. It holds no recovery
 * code: those are made when the enrolment succeeds. Stores nothing. With the ticket of an earlier offer to this session
 * that is still valid (`kept`), the same offer again; otherwise a new one.
 */
export function enrolmentOfferFor(
  session: { session: { id: string }; user: { id: string; email: string } },
  kept?: string,
): EnrolmentOffer {
  const keys = twoFactorKeys(authSettings().secret);
  const asker = {
    userId: session.user.id,
    sessionId: session.session.id,
    account: session.user.email,
  };
  return (
    (kept === undefined ? undefined : reopenEnrolment(keys, asker, kept)) ??
    offerEnrolment(keys, asker)
  );
}

/** The second factor of `userId`, for the second-factor page: never the secret or a code. */
export function secondFactorState(userId: string): Promise<TwoFactorState> {
  return readTwoFactorState(authPool(), userId);
}

/** A second-factor form: the code typed, and for enrolment the offer's ticket. */
export interface StepForm {
  code: string;
  ticket?: string;
}

type StepCall = (request: {
  body: StepForm;
  headers: Headers;
  returnHeaders: true;
}) => Promise<{ headers: Headers; response: StepAnswer }>;

/** The answer of a step, with the headers that set the new session's cookie. */
export interface StepReply extends StepAnswer {
  headers: Headers;
}

/** A second-factor step of the request with `headers`. */
async function runStep(call: StepCall, body: StepForm, headers: Headers): Promise<StepReply> {
  const result = await call({ body, headers, returnHeaders: true });
  const { outcome, recoveryCodes } = result.response;
  return recoveryCodes === undefined
    ? { outcome, headers: result.headers }
    : { outcome, recoveryCodes, headers: result.headers };
}

/**
 * Enrols the code of an authenticator app for the restricted session of the
 * request, from the offer's ticket and the code the app shows now. On success
 * the reply carries the recovery codes, once. Throws an APIError (401) when the
 * request holds no session.
 */
export function enrolSecondFactor(headers: Headers, form: StepForm) {
  return runStep((request) => auth().api.weftEnrolTwoFactor(request), form, headers);
}

/** Passes the second factor with the code of the app. */
export function verifySecondFactor(headers: Headers, form: StepForm) {
  return runStep((request) => auth().api.weftVerifyTwoFactor(request), form, headers);
}

/** Passes the second factor with a recovery code, which then never works again. */
export function recoverSecondFactor(headers: Headers, form: StepForm) {
  return runStep((request) => auth().api.weftRecoverTwoFactor(request), form, headers);
}

/** Ends the session of the request; returns the headers that clear its cookie. */
export async function endSession(headers: Headers): Promise<Headers> {
  const result = await auth().api.signOut({ headers, returnHeaders: true });
  return result.headers;
}

/**
 * Changes the password of the person of the full session of the request (S09):
 * Better Auth checks the current password against the stored hash and hashes
 * the new one, with its own settings; the core counts a wrong current password
 * towards the lock and, on success, closes every session of the person.
 */
export async function changeOwnPassword(
  session: { session: { token: string }; user: { id: string } },
  form: { current: string; password: string },
): Promise<PasswordChangeResult> {
  const context = await auth().$context;
  return changePassword(
    authPool(),
    companyOf(),
    { userId: session.user.id, sessionToken: session.session.token },
    (hash) => context.password.verify({ hash, password: form.current }),
    () => context.password.hash(form.password),
  );
}

/**
 * The business pool, for the owner's reads and changes of the lock (S10): they
 * run in the owner's own name, with the session the database proves.
 */
function ownerPool(): pg.Pool {
  const pool = businessPool();
  if (pool === undefined) throw new AuthConfigError("WEFT_BUSINESS_DATABASE_URL is not set");
  return pool;
}

/**
 * Whether `person` manages the lock of this instance's company: a bundle of
 * their roles covers it (S10's ready role "owner"), asked with their session.
 * False without the business connection: the owner's part stays hidden.
 */
export function isOwner(person: PersonActor): Promise<boolean> {
  const pool = businessPool();
  if (pool === undefined) return Promise.resolve(false);
  return isCompanyOwner(pool, companyOf(), person);
}

/** What the owner's part of the settings shows: the thresholds and the locked accounts. */
export async function lockoutOverview(person: PersonActor): Promise<{
  settings: LockoutSettings;
  locked: readonly LockedAccount[];
}> {
  const pool = ownerPool();
  const [settings, locked] = await Promise.all([
    lockoutSettingsFor(pool, companyOf(), person),
    lockedAccounts(pool, companyOf(), person),
  ]);
  return { settings, locked };
}

/** `person` unlocks `userId`, in their own name; false when refused. */
export function unlockAsOwner(person: PersonActor, userId: string): Promise<boolean> {
  return unlockAccount(ownerPool(), companyOf(), { actor: person, userId });
}

/** `person` changes the thresholds of the lock, in their own name. */
export function changeThresholdsAsOwner(person: PersonActor, values: LockoutSettings) {
  return changeLockoutSettings(ownerPool(), companyOf(), { actor: person, ...values });
}
