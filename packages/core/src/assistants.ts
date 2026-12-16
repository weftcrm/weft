// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import {
  admission,
  assistantName,
  bodyOf,
  clientId,
  digest,
  headers,
  level,
  opaque,
  origin,
  parseForm,
  registeredRedirect,
  sourceNetwork,
} from "./oauth.ts";
import type { Role } from "./team.ts";
import { matchSealedTotp, open, seal, twoFactorKeys } from "./two-factor.ts";

export { createOAuthBackchannel } from "./oauth.ts";

type Level = "read" | "write";
export interface Connection {
  id: string;
  person: string;
  label: string;
  origin: string | null;
  level: Level;
  lastUse: string | null;
  kind: "access" | "key";
  expiresAt: string | null;
}

export interface AssistantSettings {
  enabled: boolean;
  owner: boolean;
  eligible: boolean;
  roles: (Role & { allowed: boolean })[];
  connections: Connection[];
}

export function assistantSettings(pool: pg.Pool, company: string, actor: PersonActor) {
  return asViewer(
    pool,
    company,
    actor,
    async (c) =>
      (await c.query("select weft.assistant_settings() as settings")).rows[0]
        .settings as AssistantSettings,
  );
}

export type AssistantChange =
  { role: string | null; enabled: boolean } | { disconnect: string } | { locale: "en" | "it" };

export function changeAssistants(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  change: AssistantChange,
) {
  return asViewer(pool, company, actor, async (c) => {
    if ("disconnect" in change)
      await c.query("select weft.assistant_disconnect($1)", [change.disconnect]);
    else if ("locale" in change)
      await c.query("select weft.assistant_language($1)", [change.locale]);
    else await c.query("select weft.assistant_policy($1,$2)", [change.role, change.enabled]);
  });
}

interface Consent {
  name: string;
  origin: string;
  nonce: string;
  level: Level;
  eligible: boolean;
}

const requestId = /^[\w-]{16}$/;
const prefix = "__Host-weft-oauth-";
const cookie = (rid: string, value: string) =>
  `${prefix}${rid}=${value}; Path=/; Max-Age=${value ? 600 : 0}; Secure; HttpOnly; SameSite=Lax`;

export function reviewConsent(pool: pg.Pool, company: string, actor: PersonActor, rid: string) {
  if (!requestId.test(rid)) return null;
  return asViewer(
    pool,
    company,
    actor,
    async (c) =>
      (await c.query("select weft.oauth_review($1) as view", [Buffer.from(rid, "base64url")]))
        .rows[0].view as Consent | null,
  );
}

interface Pending {
  client: string;
  uri: string;
  resource: string;
  challenge: string;
  scope: Level;
  state: string | null;
  expires: number;
}

function redirect(location: string) {
  return new Response(null, { status: 303, headers: { ...headers, location } });
}

function callback(
  uri: string,
  issuer: string,
  state: string | null,
  answer: { error: string } | { code: string },
) {
  const query = new URLSearchParams({ ...answer, iss: issuer });
  if (state !== null) query.set("state", state);
  return redirect(uri + (uri.includes("?") ? "&" : "?") + query);
}

interface Browser {
  runtime: pg.Pool;
  business: pg.Pool;
  issuer: string;
  company: string;
  secret: string;
  edge: string;
}

async function matchStep(
  { runtime, secret }: Browser,
  actor: PersonActor,
  form: URLSearchParams,
  lock: () => Promise<string | null>,
  message: (tx: string, step: number) => string,
) {
  // Read ciphertext on the sign-in pool before taking the team lock.
  // SQL authenticates the match against the locked, current ciphertext.
  const row = (
    await runtime.query<{ secret: Buffer }>(
      "select secret from weft_auth.two_factors where user_id=$1",
      [actor.id],
    )
  ).rows[0];
  const tx = await lock();
  if (!tx) return null;
  if (!row) return { step: -1, check: undefined };
  const step =
    matchSealedTotp(twoFactorKeys(secret), actor.id, row.secret, form.get("totp"), Date.now()) ??
    -1;
  const check = createHash("sha256")
    .update(row.secret)
    .update(digest(message(tx, step)))
    .digest();
  return { step, check };
}

async function personalKey(
  config: Browser,
  actor: PersonActor,
  form: URLSearchParams,
  locale: string,
  signal: AbortSignal,
) {
  return asViewer(config.business, config.company, actor, async (c) => {
    signal.throwIfAborted();
    await c.query("set local lock_timeout='2s'; set local statement_timeout='5s'");
    if (form.get("action") === "open") {
      return (await c.query("select weft.assistant_key_form() as form")).rows[0].form;
    }
    const nonce = form.get("nonce") ?? "";
    if (form.get("action") === "cancel" && clientId.test(nonce)) {
      await c.query("select weft.assistant_key_cancel($1)", [nonce]);
      return { outcome: "cancelled" };
    }
    const name = assistantName(form.get("name"));
    const access = form.get("level");
    const days = form.get("days") ?? "";
    if (
      form.get("action") !== "issue" ||
      !clientId.test(nonce) ||
      (access !== "read" && access !== "write") ||
      !/^(?:[1-9]|[12][0-9]|30)$/.test(days)
    )
      return { outcome: "invalid_request" };
    if (!name) return { outcome: "invalid_name" };
    const token = opaque("wfk_");
    const hash = digest(token);
    const match = await matchStep(
      config,
      actor,
      form,
      async () => (await c.query("select weft.assistant_key_lock($1) as id", [nonce])).rows[0].id,
      (tx, step) =>
        `key:${tx}:${nonce}:${name}:${access}:${days}:${step}:${hash.toString("hex")}:${locale}`,
    );
    if (!match) return { outcome: "invalid_request" };
    signal.throwIfAborted();
    const outcome = (
      await c.query("select weft.assistant_key_issue($1,$2,$3,$4,$5,$6,$7,$8) as outcome", [
        nonce,
        name,
        access,
        Number(days),
        match.step,
        match.check,
        hash,
        locale,
      ])
    ).rows[0].outcome;
    return outcome === "issued" ? { outcome, token } : { outcome };
  });
}

async function issue(
  config: Browser,
  actor: PersonActor,
  form: URLSearchParams,
  locale: string,
  signal: AbortSignal,
) {
  const { business, company } = config;
  const rid = Buffer.from(form.get("rid") ?? "", "base64url");
  const nonce = form.get("nonce");
  const access = form.get("decision") === "deny" ? "deny" : form.get("level");
  const code = opaque("wfc_");
  const hash = digest(code);
  return asViewer(business, company, actor, async (c) => {
    signal.throwIfAborted();
    await c.query("set local lock_timeout='2s'; set local statement_timeout='5s'");
    let step = -1;
    let check: Buffer | undefined;
    if (access !== "deny") {
      const match = await matchStep(
        config,
        actor,
        form,
        async () =>
          (await c.query("select weft.oauth_consent_lock($1,$2) as id", [rid, nonce])).rows[0].id,
        (tx, step) =>
          `consent:${tx}:${rid.toString("hex")}:${nonce}:${access}:${step}:${hash.toString("hex")}`,
      );
      if (!match) return { outcome: "invalid_request" };
      ({ step, check } = match);
    }
    const result = (
      await c.query("select weft.oauth_consent_issue($1,$2,$3,$4,$5,$6,$7) as answer", [
        rid,
        nonce,
        access,
        step,
        check,
        hash,
        locale,
      ])
    ).rows[0].answer;
    signal.throwIfAborted();
    return { ...result, code };
  });
}

interface BrowserSession {
  actor: () => Promise<PersonActor | "restricted" | undefined>;
  locale: "en" | "it";
}

/** One handler per process, so the route and network limits survive requests. */
export function createOAuthBrowser(config: Browser) {
  const { runtime, business, company, secret, edge } = config;
  const issuer = origin(config.issuer);
  const resource = issuer + "/mcp";
  if (secret.length < 32 || edge.length < 32) throw new Error("Missing browser configuration");
  const key = Buffer.from(
    hkdfSync("sha256", secret, company, `oauth continuation v1 ${issuer}`, 32),
  );
  const bodies = new Map<string, number>();
  const enter = admission(
    new Map([
      // Reserve a fifth of the authorization rate for signed-in people during bursts.
      ["authorize", { rate: 16, active: 12, networkRate: 4, networkActive: 4 }],
      ["signed-in", { rate: 4, active: 4 }],
      ["body", { rate: 20, active: 16, networkRate: 6, networkActive: 3 }],
      ["continue", { rate: 10, active: 16 }],
      ["consent", { rate: 5, active: 8 }],
    ]),
  );
  return async (request: Request, session: BrowserSession): Promise<Response> => {
    const fail = (status = 400) => new Response(null, { status, headers });
    const url = new URL(request.url);
    const ip = request.headers.get("x-weft-client-ip") ?? "";
    if (
      !isIP(ip) ||
      ip.includes("%") ||
      !timingSafeEqual(digest(request.headers.get("x-weft-edge-secret") ?? ""), digest(edge))
    )
      return fail(403);
    const rid = /^\/oauth\/continue\/([\w-]{16})$/.exec(url.pathname)?.[1];
    const keyRequest = url.pathname === "/oauth/keys";
    const route = rid
      ? "continue"
      : url.pathname === "/oauth/authorize"
        ? "authorize"
        : keyRequest || url.pathname === "/oauth/consent"
          ? "consent"
          : null;
    if (
      !route ||
      request.method !== (route === "consent" ? "POST" : "GET") ||
      (url.search && route !== "authorize")
    )
      return fail();
    const network = sourceNetwork(ip);
    let release: (() => void) | null = null;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10000)]);
    try {
      signal.throwIfAborted();
      const cookies = (request.headers.get("cookie") ?? "")
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s.startsWith(prefix));
      if (route === "authorize") {
        if (url.search.length > 8192) return fail();
        const form = parseForm(url.search.slice(1));
        const client = form?.get("client_id") ?? "";
        const uri = form?.get("redirect_uri") ?? "";
        if (!form || !clientId.test(client) || !uri) return fail();
        if (cookies.length >= 3) return fail(429);
        release = enter(route, network);
        if (!release) {
          const actor = await session.actor();
          if (!actor || actor === "restricted") return fail(429);
          release = enter("signed-in", network);
          if (!release) return fail(429);
        }
        const registration = await withCompany(runtime, company, async (c) => {
          await c.query("set local statement_timeout='5s'");
          return (await c.query("select weft.oauth_client($1) as app", [client])).rows[0].app as {
            redirects: string[];
            known: boolean;
          } | null;
        });
        if (!registration?.redirects.some((u) => registeredRedirect(u, uri))) return fail();
        const state = form.get("state");
        const reject = (error: string) =>
          registration.known ? callback(uri, issuer, state, { error }) : fail();
        if (form.get("response_type") !== "code") return reject("unsupported_response_type");
        const challenge = form.get("code_challenge") ?? "";
        if (
          form.get("code_challenge_method") !== "S256" ||
          !/^[-\w]{43}$/.test(challenge) ||
          Buffer.from(challenge, "base64url").toString("base64url") !== challenge ||
          (form.has("response_mode") && form.get("response_mode") !== "query") ||
          Buffer.byteLength(state ?? "") > 1024
        )
          return reject("invalid_request");
        if (form.get("resource") !== resource) return reject("invalid_target");
        const scope = level(form.get("scope")) ?? "write";
        if (scope === "invalid") return reject("invalid_scope");
        const id = randomBytes(12).toString("base64url");
        const pending: Pending = {
          client,
          uri,
          resource,
          challenge,
          scope,
          state,
          expires: Date.now() + 600000,
        };
        const sealed = seal(key, Buffer.from(JSON.stringify(pending)), id).toString("base64url");
        if (cookie(id, sealed).length > 4096) return reject("invalid_request");
        const response = redirect(issuer + "/oauth/continue/" + id);
        response.headers.set("set-cookie", cookie(id, sealed));
        return response;
      }
      if (rid) {
        const name = prefix + rid + "=";
        const matches = cookies.filter((s) => s.startsWith(name));
        const value = matches[0]?.slice(name.length);
        const plain =
          value &&
          matches.length === 1 &&
          /^[\w-]+$/.test(value) &&
          open(key, Buffer.from(value, "base64url"), rid);
        if (!plain) return fail();
        const pending = JSON.parse(plain.toString()) as Pending;
        if (pending.expires <= Date.now()) return fail();
        const actor = await session.actor();
        if (actor === "restricted") return redirect(issuer + "/two-factor?connect=" + rid);
        if (!actor) return redirect(issuer + "/sign-in?connect=" + rid);
        release = enter(route, network);
        if (!release) return fail(429);
        const ok = await asViewer(business, company, actor, async (c) => {
          await c.query("set local lock_timeout='2s'; set local statement_timeout='5s'");
          // Bound the deadline by both clocks. A small host/DB skew must
          // never extend consent or invalidate a freshly issued cookie.
          const row = await c.query(
            "select weft.oauth_continue($1,$2,$3,$4,$5,$6,$7,least($8::timestamptz,clock_timestamp()+interval '10 minutes')) as ok",
            [
              Buffer.from(rid, "base64url"),
              pending.client,
              pending.uri,
              pending.resource,
              Buffer.from(pending.challenge, "base64url"),
              pending.scope,
              pending.state,
              new Date(pending.expires),
            ],
          );
          signal.throwIfAborted();
          return row.rows[0].ok;
        });
        const response = ok
          ? redirect(issuer + "/oauth/consent/" + rid)
          : fail(ok === null ? 429 : 400);
        response.headers.set("set-cookie", cookie(rid, ""));
        return response;
      }
      // With no-referrer, Chromium sends Origin: null on a form POST.
      const from = request.headers.get("origin");
      if (
        from !== issuer &&
        !(
          (from === null || from === "null") &&
          request.headers.get("sec-fetch-site") === "same-origin"
        )
      )
        return fail(403);
      if (
        request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
      )
        return fail(415);
      const length = request.headers.get("content-length");
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > 4096)) return fail(413);
      const actor = await session.actor();
      if (!actor || actor === "restricted") return fail(403);
      // Only a full session may stream a form. Slow or malformed input never
      // occupies an approval slot or spends the transaction rate budget.
      if ((bodies.get(actor.id) ?? 0) >= 2) return fail(429);
      const finishBody = enter("body", network);
      if (!finishBody) return fail(429);
      bodies.set(actor.id, (bodies.get(actor.id) ?? 0) + 1);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
      let body: string | null;
      try {
        body = await bodyOf(request, deadline, 4096);
      } catch {
        return fail(deadline.aborted ? 408 : 400);
      } finally {
        const active = (bodies.get(actor.id) ?? 1) - 1;
        if (active) bodies.set(actor.id, active);
        else bodies.delete(actor.id);
        finishBody();
      }
      if (body === null) return fail(413);
      const form = body && parseForm(body);
      if (keyRequest && form) {
        release = enter(route, network);
        if (!release) return fail(429);
        const answer = await personalKey(config, actor, form, session.locale, signal);
        return Response.json(answer, { headers });
      }
      if (
        !form ||
        !requestId.test(form.get("rid") ?? "") ||
        !clientId.test(form.get("nonce") ?? "") ||
        !["deny", "approve"].includes(form.get("decision") ?? "") ||
        (form.get("decision") === "approve" && !["read", "write"].includes(form.get("level") ?? ""))
      )
        return fail();
      release = enter(route, network);
      if (!release) return fail(429);
      const answer = await issue(config, actor, form, session.locale, signal);
      if (answer.outcome === "code")
        return callback(answer.redirect, issuer, answer.state, { code: answer.code });
      if (answer.outcome === "declined") return new Response(null, { status: 200, headers });
      if (answer.outcome === "access_denied")
        return callback(answer.redirect, issuer, answer.state, { error: "access_denied" });
      if (answer.outcome === "wrong_code" || answer.outcome === "not_enrollable") {
        // A retry must not silently switch a read-only choice back to write.
        const retry = new URLSearchParams({ error: answer.outcome });
        if (form.get("level") === "read") retry.set("level", "read");
        return redirect(`${issuer}/oauth/consent/${form.get("rid")}?${retry}`);
      }
      return fail();
    } catch (error) {
      if ((error as { code?: string })?.code === "42501") return fail(403);
      return fail(signal.aborted ? 408 : 503);
    } finally {
      release?.();
    }
  };
}
