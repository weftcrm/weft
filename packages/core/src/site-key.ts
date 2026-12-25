// SPDX-License-Identifier: AGPL-3.0-only
// The key of the website of a site, and the contact form of that website. The key is made here
// and shown once; only its hash goes to the database. A request is only stored when it
// arrives. The worker gives it its contact later (webTick), so neither an answer nor its time
// depends on who is in the contacts.
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionFailedError } from "./audit.ts";
import {
  asViewer,
  normalizeContactEmail,
  normalizeContactName,
  normalizeContactPhone,
} from "./contacts.ts";
import { withCompany } from "./context.ts";
import { performAction, SITE_KEY_SET_REF } from "./core-actions.ts";
import { requireUuid } from "./team.ts";

export interface SiteKeyView {
  readonly id: string;
  readonly zone: string;
  readonly key: {
    /** It changes with each new key. `changeSiteKey` needs it to notice another change. */
    readonly id: string;
    readonly active: boolean;
    readonly madeAt: string;
    readonly usedAt: string | null;
    /** Who receives the new contacts. */
    readonly agent: string | null;
    /** Until when the key before this one still works. */
    readonly oldUntil: string | null;
    /** The requests that a limit refused today. */
    readonly refused: number;
  } | null;
  /** The requests that arrived today. */
  readonly today: number;
  /** The bookings made today, the ones that the limit refused today, and the ones that a person must decide. */
  readonly bookings?: { readonly today: number; readonly refused: number; readonly stuck: number };
  /** Since when a request waits for the worker. */
  readonly waiting: string | null;
  readonly people: readonly { readonly id: string; readonly name: string | null }[];
}

/** After how many hours the old key stops: 0 is at once. */
export const SITE_KEY_GRACE = [0, 1, 24] as const;
export type SiteKeyChange =
  | { readonly op: "new"; readonly grace: number }
  | { readonly op: "on" | "off" }
  | { readonly op: "agent"; readonly agent: string | null };

/** Somebody changed the key, or the person chosen no longer receives contacts at the site. */
export class SiteKeyStaleError extends Error {
  constructor() {
    super("the key changed after this change was made from it");
    this.name = "SiteKeyStaleError";
  }
}

/** The sites whose key `viewer` may change; empty for everybody else. */
export async function readSiteKeys(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<readonly SiteKeyView[]> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const { rows } = await client.query<{ sites: SiteKeyView[] }>(
      "select weft.site_keys_for() as sites",
    );
    return rows[0]?.sites ?? [];
  });
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest();

/** Changes the key of `site`, starting from the one that `seen` names. A new key is returned: nobody can read it again. */
export async function changeSiteKey(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  site: string,
  seen: string | null,
  change: SiteKeyChange,
): Promise<string | null> {
  const key = change.op === "new" ? `weft_site_${randomBytes(32).toString("base64url")}` : null;
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: SITE_KEY_SET_REF,
      target: { kind: "site", id: requireUuid(site, "the site") },
      input: { ...change, seen, ...(key ? { digest: sha256(key).toString("hex") } : {}) },
    });
  } catch (error) {
    if (error instanceof ActionFailedError && (error.cause as { code?: unknown })?.code === "WFK01")
      throw new SiteKeyStaleError();
    throw error;
  }
  return key;
}

export const CLICK_IDS = [
  "gclid",
  "gbraid",
  "wbraid",
  "fbclid",
  "fbc",
  "fbp",
  "msclkid",
  "ttclid",
] as const;
export const CAMPAIGN = [
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
] as const;

/** What a visitor sent, as it is kept. The times are the ones that the website says. */
export interface SiteRequestDetails {
  readonly name: string;
  readonly phone?: string;
  readonly email?: string;
  readonly message?: string;
  readonly form?: string;
  readonly answers?: readonly { readonly label: string; readonly text: string }[];
  readonly marketing?: { readonly text: string; readonly version: string; readonly at: string };
  readonly click?: Readonly<
    Partial<
      Record<(typeof CLICK_IDS)[number] | (typeof CAMPAIGN)[number] | "at" | "landing", string>
    >
  >;
}
export interface SiteRequest {
  readonly id: string;
  /** When Weft received it. */
  readonly at: string;
  readonly details: SiteRequestDetails;
  /** The hour that the request booked. */
  readonly booking?: SiteBooking | null;
}
export interface SiteBooking {
  readonly id: string;
  /** `stuck` holds its hour without an appointment, until a person decides. */
  readonly state: "held" | "booked" | "stuck" | "freed";
  readonly reason: "past" | "closed" | "person" | "access" | "failed" | null;
  readonly at: string;
  readonly zone: string;
  readonly minutes: number;
  readonly video: boolean;
}

/** The requests of a contact, newest first; empty for who may not read all of the contact. */
export async function readSiteRequests(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contact: string,
): Promise<readonly SiteRequest[]> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const { rows } = await client.query<{ requests: SiteRequest[] }>(
      "select weft.web_requests_for($1) as requests",
      [contact],
    );
    return rows[0]?.requests ?? [];
  });
}

export type Fields = Record<string, (value: unknown) => unknown>;
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Text without the characters that nobody sees; undefined when it is not text, is empty or is too
 * long. The ones of class Cf go too: they turn the direction of the text or hide in it. Only the
 * two joiners stay, because emoji, Persian and the languages of India are written with them.
 */
const text =
  (max: number, lines = false) =>
  (value: unknown) => {
    if (typeof value !== "string" || value.length > max) return undefined;
    const plain = value
      .replace(/\r\n?/g, "\n")
      .replace(lines ? /\p{Cs}|(?![\n\t])\p{Cc}/gu : /[\p{Cs}\p{Cc}]/gu, lines ? "" : " ")
      .replace(/(?![\u200c\u200d])\p{Cf}/gu, "")
      .trim();
    return /[^\s\u200c\u200d]/.test(plain) ? plain : undefined;
  };
export const matching = (pattern: RegExp) => (value: unknown) =>
  typeof value === "string" && pattern.test(value) ? value : undefined;
const time = (value: unknown) =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,9})?)?(Z|[+-]\d\d:\d\d)$/.test(value) &&
  !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined;
/** The address without anything that can name a person: of what follows the path only the known names stay. */
const landing = (value: unknown) => {
  if (typeof value !== "string" || value.length > 2000 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const kept = new URLSearchParams();
  for (const name of [...CLICK_IDS, ...CAMPAIGN]) {
    const found = CLICK[name]?.(url.searchParams.get(name));
    if (typeof found === "string") kept.set(name, found);
  }
  return url.origin + url.pathname + (kept.size ? `?${kept}` : "");
};
const CLICK: Fields = {
  ...Object.fromEntries(CLICK_IDS.map((name) => [name, matching(/^[\w.~-]{1,512}$/)])),
  ...Object.fromEntries(CAMPAIGN.map((name) => [name, text(200)])),
  at: time,
  landing,
};
const MARKETING: Fields = { text: text(4000, true), version: text(100), at: time };
const ANSWER: Fields = { label: text(200), text: text(1000, true) };

/** Reads an object of known fields. The name of each wrong or unknown one goes into `wrong`. */
function read(value: unknown, fields: Fields, path: string, wrong: Set<string>, all = false) {
  const result: Record<string, unknown> = {};
  if (!isObject(value)) {
    wrong.add(path.slice(0, -1));
    return result;
  }
  for (const name of Object.keys(value))
    if (!Object.hasOwn(fields, name)) wrong.add(path + name.slice(0, 60));
  for (const [name, take] of Object.entries(fields)) {
    if (!Object.hasOwn(value, name) || value[name] === null) {
      if (all) wrong.add(path + name);
      continue;
    }
    const taken = take(value[name]);
    if (taken === undefined) wrong.add(path + name);
    else result[name] = taken;
  }
  return result;
}

/** The same text for the same content, whatever the order of its fields. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, part) =>
    isObject(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );

/** One request of a website, or the names of its wrong fields. `more` are fields that it must also have. */
export function siteRequest(
  body: unknown,
  more: Fields = {},
):
  | { wrong: string[] }
  | {
      number: string;
      content: Buffer;
      details: SiteRequestDetails;
      more: Record<string, unknown>;
    } {
  const wrong = new Set<string>();
  const nested =
    (fields: Fields, name: string, all = false) =>
    (value: unknown) =>
      read(value, fields, `${name}.`, wrong, all);
  const known: Fields = {
    id: matching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
    name: (value) => normalizeContactName(text(400)(value)) ?? undefined,
    phone: (value) => {
      const phone = normalizeContactPhone(value);
      return phone && phone.replace(/\D/g, "").length >= 6 ? phone : undefined;
    },
    email: (value) => normalizeContactEmail(value) ?? undefined,
    message: text(4000, true),
    form: matching(/^[\w-]{1,60}$/),
    answers: (value) =>
      Array.isArray(value) && value.length <= 20
        ? value.map((item, index) => read(item, ANSWER, `answers.${index}.`, wrong, true))
        : undefined,
    marketing: nested(MARKETING, "marketing", true),
    click: nested(CLICK, "click"),
    ...more,
  };
  if (!isObject(body)) return { wrong: ["body"] };
  const { id, ...details } = read(body, known, "", wrong);
  const extra: Record<string, unknown> = {};
  for (const name of Object.keys(more)) {
    if (details[name] === undefined) wrong.add(name);
    extra[name] = details[name];
    delete details[name];
  }
  if (!id) wrong.add("id");
  if (!details.name) wrong.add("name");
  if (!details.phone && !details.email) wrong.add("phone").add("email");
  if (wrong.size) return { wrong: [...wrong].slice(0, 20) };
  const number = String(id).toLowerCase();
  return {
    number,
    // The number is unknown to who reads the database, so the hash of a short text cannot be guessed.
    content: sha256(`${number}\n${canonical({ ...body, id: number })}`),
    details: details as unknown as SiteRequestDetails,
    more: extra,
  };
}

export const SITE_REQUEST_BYTES = 16_384;

/** The body as JSON; null when it is too big, undefined when it is not JSON. */
export async function bodyOf(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length")) > SITE_REQUEST_BYTES) return null;
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const part of request.body ?? []) {
    length += part.byteLength;
    if (length > SITE_REQUEST_BYTES) return null;
    parts.push(part);
  }
  try {
    return (
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))) ??
      undefined
    );
  } catch {
    return undefined;
  }
}

export const say = (status: number, body: object, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/** The hash of the key of a request; null when it has none. */
export const keyOf = (request: Request): Buffer | null => {
  const key = /^Bearer (weft_site_[\w-]{43})$/.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];
  return key && !request.headers.has("next-action") ? sha256(key) : null;
};

/**
 * The answer to a website that sends a contact. Null when its key does not open: the route then
 * answers as for an address that does not exist, without having read the body.
 */
export async function receiveSiteContact(
  pool: pg.Pool,
  companyId: string,
  request: Request,
): Promise<Response | null> {
  const key = keyOf(request);
  if (!key) return null;
  const receive = (number: string | null, content: Buffer | null, details: object | null) =>
    withCompany(pool, companyId, async (client) => {
      const { rows } = await client.query<{ answer: string | null }>(
        "select weft.web_receive($1, $2, $3, $4) as answer",
        [key, number, content, details],
      );
      return rows[0]?.answer ?? null;
    });
  try {
    if ((await receive(null, null, null)) === null) return null;
  } catch (error) {
    // A database one version older has no keys.
    if ((error as { code?: unknown } | null)?.code === "42883") return null;
    throw error;
  }
  const body = await bodyOf(request);
  if (body === null) return say(413, { error: "too_big" });
  const read = siteRequest(body);
  if ("wrong" in read) return say(400, { error: "invalid", fields: read.wrong });
  switch (await receive(read.number, read.content, read.details)) {
    case "received":
      return say(202, { received: true });
    case "different":
      return say(409, { error: "different" });
    case "minute":
      return say(429, { error: "limit" }, { "retry-after": "60" });
    case "day":
      return say(429, { error: "limit" }, { "retry-after": "3600" });
    default:
      return null;
  }
}

/** Gives the oldest waiting request its contact. False when nothing waits. */
export async function webTick(pool: pg.Pool, companyId: string): Promise<boolean> {
  return withCompany(pool, companyId, async (client) => {
    const { rows } = await client.query<{ worked: boolean }>("select weft.web_job() as worked");
    return rows[0]?.worked === true;
  });
}

export async function runWeb(pool: pg.Pool, companyId: string, signal: AbortSignal) {
  let failed = "";
  while (!signal.aborted) {
    const worked = await webTick(pool, companyId).then(
      (done) => {
        failed = "";
        return done;
      },
      (error: { code?: unknown } | null) => {
        // Once for each reason: Settings says since when the requests wait.
        const reason = String(error?.code ?? "unknown");
        if (reason !== failed) console.error(`The requests of the websites wait: ${reason}`);
        failed = reason;
        return false;
      },
    );
    if (!worked) await pause(3000, undefined, { signal }).catch(() => {});
  }
}
