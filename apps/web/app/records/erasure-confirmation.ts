// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { PersonActor } from "@weft/core";

// The erasure fact records the actor, but the calendar links and their count
// are gone. Bind the short-lived confirmation to the session that erased them.
function signature(company: string, person: PersonActor, payload: string) {
  const secret = process.env.WEFT_AUTH_SECRET;
  if (!secret || secret.length < 32 || person.credential.kind !== "web") return null;
  const key = hkdfSync("sha256", secret, "weft", "weft erasure confirmation v1", 32);
  return createHmac("sha256", key)
    .update(JSON.stringify(["erasure", company, person.id, person.credential.session, payload]))
    .digest("base64url");
}

export function confirmationPath(company: string, person: PersonActor, copies: number) {
  const payload = `${Date.now() + 120_000}.${copies}`;
  const mac = signature(company, person, payload);
  return mac ? `/records?erased=${payload}.${mac}#privacy` : "/records#privacy";
}

export function confirmedCopies(company: string, person: PersonActor, receipt: unknown) {
  if (typeof receipt !== "string") return null;
  const match = /^(\d{13})\.(\d{1,10})\.([\w-]{43})$/.exec(receipt);
  if (!match || Number(match[1]) <= Date.now()) return null;
  const mac = signature(company, person, `${match[1]}.${match[2]}`);
  return mac && timingSafeEqual(Buffer.from(mac), Buffer.from(match[3] ?? ""))
    ? Number(match[2])
    : null;
}
