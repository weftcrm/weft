// SPDX-License-Identifier: AGPL-3.0-only
import { ECDH } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";

export const PUSH_HOSTS = new Set([
  "web.push.apple.com",
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
]);

/** Use the same canonical spelling for storage, the VAPID audience and HTTPS. */
export function pushEndpoint(raw: string): URL | undefined {
  if (
    typeof raw !== "string" ||
    raw.length > 2048 ||
    !/^https:\/\/[a-z0-9.-]+(:443)?\/[^\s#\\]+$/i.test(raw) ||
    !URL.canParse(raw)
  )
    return;
  const url = new URL(raw);
  if (!PUSH_HOSTS.has(url.hostname) || url.port || url.href.length > 2048) return;
  return url;
}

export interface PushDevice {
  id: string;
  label: string;
  current: boolean;
}

export function pushDevices(pool: pg.Pool, company: string, viewer: PersonActor) {
  return asViewer(pool, company, viewer, async (client) => {
    const result = await client.query<{ devices: PushDevice[] }>(
      "select weft.push_devices_for() as devices",
    );
    return result.rows[0]?.devices ?? [];
  });
}

export function removePushDevice(pool: pg.Pool, company: string, viewer: PersonActor, id: string) {
  return asViewer(pool, company, viewer, async (client) => {
    await client.query("select weft.push_remove($1)", [id]);
  });
}

export async function subscribePush(
  pool: pg.Pool,
  company: string,
  viewer: PersonActor,
  input: { label: string; locale: string; endpoint: string; p256dh: string; auth: string },
) {
  const url = pushEndpoint(input.endpoint);
  const { label, locale, p256dh, auth } = input;
  if (
    !url ||
    typeof label !== "string" ||
    label.length > 60 ||
    typeof p256dh !== "string" ||
    !/^B[A-Za-z0-9_-]{86}$/.test(p256dh) ||
    typeof auth !== "string" ||
    !/^[A-Za-z0-9_-]{22}$/.test(auth) ||
    Buffer.from(auth, "base64url").toString("base64url") !== auth ||
    ECDH.convertKey(p256dh, "prime256v1", "base64url", "base64url") !== p256dh
  ) {
    throw new Error("Invalid push subscription");
  }
  return asViewer(pool, company, viewer, async (client) => {
    const result = await client.query<{ id: string }>(
      "select weft.push_subscribe($1,$2,$3,$4,$5) as id",
      [label.trim(), locale, url.href, p256dh, auth],
    );
    return result.rows[0]?.id;
  });
}
