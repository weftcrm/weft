// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";

export type Credential =
  | { readonly kind: "web"; readonly session: string }
  | { readonly kind: "assistant"; readonly token: string }
  | { readonly kind: "confirmed"; readonly confirmation: string; readonly session: string }
  /**
   * The signing screen of one quote (S93). Its token proves the salesperson
   * only while the signing request is open, and only for the signature.
   */
  | { readonly kind: "signing"; readonly token: string };

export function hasCredential(value: Credential | undefined): boolean {
  if (value?.kind === "assistant" || value?.kind === "signing")
    return typeof value.token === "string" && value.token !== "";
  return (
    (value?.kind === "web" ||
      (value?.kind === "confirmed" &&
        typeof value.confirmation === "string" &&
        value.confirmation !== "")) &&
    typeof value.session === "string" &&
    value.session !== ""
  );
}

/** Bind this transaction to the identity verified by the database. */
export async function proveCredential(
  client: pg.ClientBase,
  credential: Credential,
): Promise<string> {
  const result = await (credential.kind === "web"
    ? client.query<{ person: string }>("select weft.prove_session($1) as person", [
        credential.session,
      ])
    : credential.kind === "assistant"
      ? client.query<{ person: string }>("select weft.bind_assistant($1) as person", [
          credential.token,
        ])
      : credential.kind === "signing"
        ? client.query<{ person: string }>("select weft.prove_signing($1) as person", [
            credential.token,
          ])
        : client.query<{ person: string }>("select weft.prove_confirmed_call($1,$2) as person", [
            credential.confirmation,
            credential.session,
          ]));
  const person = result.rows[0]?.person;
  if (!person) throw new Error("Missing database identity");
  return person;
}
