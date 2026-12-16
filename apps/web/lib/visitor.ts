// SPDX-License-Identifier: AGPL-3.0-only
// The session of a request, and the kind of visitor it makes (lib/access.ts).
// Better Auth reads the session itself (lib/auth.ts, readSessionFrom), with its
// own cookie parser and cookie name, so the access check and Better Auth never
// disagree on whether a request carries a session. A request without a Cookie
// header is anonymous and costs nothing; one with cookies but no session cookie
// costs no database query either. When sign-in is not configured and the
// cookies may hold a session, this throws AuthConfigError and the caller fails
// closed.
import type { PersonActor } from "@weft/core";
import { type Visitor, visitorOf } from "./access";
import { readSessionFrom } from "./auth";

export const readSession = readSessionFrom;

export async function readVisitor(headers: Headers): Promise<Visitor> {
  return visitorOf(await readSessionFrom(headers));
}

/** A server action refused to a restricted session, or to a visitor who is not signed in. */
export class ForbiddenError extends Error {
  readonly status = 403;

  constructor(message = "forbidden: finish setting up two-step sign-in first") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/**
 * Every server action calls this first: a restricted session may run none. The
 * proxy refuses them already (proxy.ts); this keeps the rule when an action is
 * reached some other way.
 */
export async function refuseRestricted(headers: Headers): Promise<void> {
  if ((await readVisitor(headers)) === "restricted") throw new ForbiddenError();
}

/**
 * The person of a full session, with the session's token, or undefined. The
 * database proves the token again on every read and every action (S10), so
 * what the person may see and do is decided there, for that session.
 */
export function personOf(
  session: Awaited<ReturnType<typeof readSessionFrom>>,
): PersonActor | undefined {
  if (visitorOf(session) !== "full" || session === null || session === undefined) return undefined;
  return {
    kind: "user",
    id: session.user.id,
    credential: { kind: "web", session: session.session.token },
  };
}

/**
 * The person a server action acts for: the person of a full session. A
 * restricted session or an anonymous visitor is refused (403). Every action
 * that reads or changes company data calls this, and acts in that person's
 * name, so the database decides what the person may do.
 */
export async function requirePerson(headers: Headers): Promise<PersonActor> {
  const session = await readSessionFrom(headers);
  if (visitorOf(session) === "restricted") throw new ForbiddenError();
  const person = personOf(session);
  if (person === undefined) throw new ForbiddenError("forbidden: sign in first");
  return person;
}
