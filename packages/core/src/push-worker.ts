// SPDX-License-Identifier: AGPL-3.0-only
import { createECDH } from "node:crypto";
import { lookup } from "node:dns/promises";
import { type RequestOptions, request } from "node:https";
import { BlockList, isIP } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import type pg from "pg";
import { generateRequestDetails } from "web-push";
import { readAppOrigin } from "./base-url.ts";
import { withCompany } from "./context.ts";
import { PUSH_HOSTS, pushEndpoint } from "./push.ts";

interface Vapid {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export function pushSettings(env: NodeJS.ProcessEnv): Vapid | undefined {
  const { WEFT_VAPID_PUBLIC_KEY: publicKey, WEFT_VAPID_PRIVATE_KEY: privateKey } = env;
  if (!publicKey && !privateKey) return;
  const base = readAppOrigin(env.WEFT_BASE_URL);
  const key = createECDH("prime256v1");
  try {
    if (privateKey && publicKey && "origin" in base && base.origin.startsWith("https:")) {
      key.setPrivateKey(privateKey, "base64url");
      if (key.getPublicKey("base64url") === publicKey)
        return { publicKey, privateKey, subject: base.origin };
    }
  } catch {
    /* Report names only. */
  }
  throw new Error("Check WEFT_VAPID_PUBLIC_KEY, WEFT_VAPID_PRIVATE_KEY and WEFT_BASE_URL");
}

// Exclude the IANA special-purpose blocks, multicast and reserved space.
// For IPv6 accept only global unicast outside special allocations.
const excluded = new BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.31.196.0", 24],
  ["192.52.193.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["192.175.48.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  excluded.addSubnet(prefix, bits);
for (const [prefix, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["2620:4f:8000::", 48],
  ["3fff::", 20],
] as const)
  excluded.addSubnet(prefix, bits, "ipv6");

export function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !excluded.check(ip);
  return (
    isIP(ip) === 6 &&
    !ip.includes("%") &&
    /^[23][0-9a-f]{3}:/i.test(ip) &&
    !excluded.check(ip, "ipv6")
  );
}

interface Target {
  endpoint: string;
  p256dh: string;
  auth: string;
  locale: string;
  confirmation: string;
  connection?: string;
  app?: string;
  origin?: string | null;
  ttl: number;
}

function post(options: RequestOptions, body: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(options, (response) => {
      resolve(response.statusCode ?? 0);
      response.destroy();
    });
    req.on("error", reject);
    req.end(body);
  });
}

const transport = {
  resolve: async (host: string) => (await lookup(host, { all: true })).map((row) => row.address),
  post,
};

/** Claim one delivery. DNS and the provider response never hold a DB connection. */
export async function deliverPush(
  pool: pg.Pool,
  company: string,
  vapid: Vapid,
  service = transport,
) {
  const claim = await withCompany(
    pool,
    company,
    async (client) =>
      (await client.query<{ token: string; host: string }>("select * from weft.claim_push()"))
        .rows[0],
  );
  if (!claim) return false;
  const { token, host } = claim;
  const signal = AbortSignal.timeout(5000);
  let status = 0;
  try {
    if (!PUSH_HOSTS.has(host)) throw new Error("Invalid destination");
    const addresses = await Promise.race([
      service.resolve(host),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      ),
    ]);
    const address = addresses[0];
    if (!address || !addresses.every(publicAddress)) throw new Error("Invalid address");
    const family = isIP(address);
    const started = await withCompany(pool, company, async (client) => {
      const row =
        (await client.query<Target>("select * from weft.push_target($1)", [token])).rows[0] ??
        (await client.query<Target>("select * from weft.connection_push_target($1)", [token]))
          .rows[0];
      if (!row || row.ttl <= 0) return;
      const url = pushEndpoint(row.endpoint);
      if (!url || url.hostname !== host) return;
      const id = row.connection ?? row.confirmation;
      const title = row.connection
        ? row.locale === "it"
          ? `Assistente collegato · ${row.app} (${row.origin ?? "chiave personale"})`
          : `Assistant connected · ${row.app} (${row.origin ?? "personal key"})`
        : row.locale === "it"
          ? "Richiesta del tuo assistente"
          : "Request from your assistant";
      const { headers, body } = generateRequestDetails(
        { endpoint: url.href, keys: { auth: row.auth, p256dh: row.p256dh } },
        JSON.stringify(row.connection ? { title, id, connected: true } : { title, id }),
        { vapidDetails: vapid, TTL: row.ttl, topic: id.replaceAll("-", "") },
      );
      // One fresh socket. Keep the hostname for Host, SNI and certificate
      // validation. No second resolution, pooled sockets or redirects.
      signal.throwIfAborted();
      const response = service
        .post(
          {
            method: "POST",
            hostname: host,
            servername: host,
            port: 443,
            path: url.pathname + url.search,
            headers,
            signal,
            agent: false,
            rejectUnauthorized: true,
            family,
            lookup: (_name, _options, done) => done(null, address, family),
          },
          body,
        )
        .catch(() => 0);
      return { response };
    });
    status = started ? await started.response : 204;
  } catch {
    // Never log a capability URL, key, payload or provider response.
    status = 0;
  }
  if (status < 200 || status >= 300)
    console.error(
      "Push delivery failed",
      PUSH_HOSTS.has(host) ? host : "unknown",
      status || "transport",
    );
  await withCompany(pool, company, (client) =>
    client.query("select weft.finish_push($1,$2,$3)", [
      token,
      status === 0 || status === 408 || status === 429 || status >= 500,
      status === 403 || status === 404 || status === 410,
    ]),
  );
  return true;
}

/** Separate from SMTP so a slow relay cannot block phone notices. */
export async function runPush(pool: pg.Pool, company: string, vapid: Vapid, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      if (await deliverPush(pool, company, vapid)) continue;
    } catch {
      console.error("Push delivery unavailable");
    }
    await pause(1000, undefined, { signal }).catch(() => undefined);
  }
}
