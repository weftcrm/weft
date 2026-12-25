// SPDX-License-Identifier: AGPL-3.0-only
// Address suggestions (migration 0164): the server asks the provider of the official plugin, with
// the key of the vault, for a person who may write that address. The field works without it, so
// every answer of here is a suggestion or nothing, never an error for the person.
import {
  type AddressAnswer,
  type AddressSuggestion,
  googlePlaces,
  isAddressId,
  settings,
} from "@weft/plugin-google-address";
import { binding, type VaultScope, vaultKeys } from "./connectors/vault.ts";
import { asViewer, CONTACT_LIMITS } from "./contacts.ts";
import { open } from "./two-factor.ts";

/** Another official plugin with the same shape would take its place here. */
const provider = googlePlaces;

export const ADDRESS_ID = provider.plugin;
export const addressSettings = settings;
export { type AddressSuggestion, isAddressId };

/** One address that a person is writing. */
export interface AddressDraft {
  /** Null for a new contact. */
  readonly contactId: string | null;
  /** A random id for this address, until a choice ends it. */
  readonly session: string;
  readonly language: string;
  readonly signal?: AbortSignal;
}

/** `stop`: no further question of this form can have an answer. */
interface Outcome<T> {
  readonly value: T | null;
  readonly stop: boolean;
}

interface Ticket {
  answer: "ok" | "off" | "month" | "day" | "minute" | "session";
  installation: string;
  reference: string;
  origin: string;
  key_id: string;
  sealed: Buffer;
  troubled: boolean;
}

async function ask<T>(
  scope: VaultScope,
  draft: AddressDraft,
  choice: boolean,
  send: (call: Parameters<typeof provider.suggest>[1]) => Promise<AddressAnswer<T>>,
): Promise<Outcome<T>> {
  const { business, companyId, actor } = scope;
  // The connection goes back before the request leaves.
  const ticket = await asViewer(business, companyId, actor, async (client) => {
    const { rows } = await client.query<Ticket>("select * from weft.address_ticket($1,$2,$3,$4)", [
      provider.notice,
      draft.contactId,
      draft.session,
      choice,
    ]);
    return rows[0];
  });
  if (ticket?.answer !== "ok")
    return { value: null, stop: ticket?.answer !== "minute" && ticket?.answer !== "session" };
  // Only now: a server without this key says nothing wrong while nobody uses the suggestions.
  const keys = vaultKeys();
  const { reference, installation, origin, sealed } = ticket;
  const token =
    origin === provider.origin && ticket.key_id === keys.id
      ? open(
          keys.key,
          sealed,
          binding(companyId, installation, provider.connector, origin, reference, keys.id),
        )
      : null;
  if (!token) return { value: null, stop: true };
  try {
    const answer = await send({
      key: token.toString(),
      session: draft.session,
      language: draft.language,
      transport: fetch,
      signal: draft.signal,
    });
    const problem = answer.ok || answer.problem === "away" ? null : answer.problem;
    if (problem !== null || (answer.ok && ticket.troubled))
      await asViewer(business, companyId, actor, (client) =>
        client.query("select weft.address_problem($1,$2)", [reference, problem]),
      );
    return answer.ok
      ? { value: answer.value, stop: false }
      : { value: null, stop: problem !== null };
  } finally {
    token.fill(0);
  }
}

export async function suggestAddresses(
  scope: VaultScope,
  draft: AddressDraft,
  text: string,
): Promise<Outcome<AddressSuggestion[]>> {
  const written = text.replace(/\s+/g, " ").trim();
  if (written === "" || written.length > CONTACT_LIMITS.address)
    return { value: null, stop: false };
  return ask(scope, draft, false, (call) => provider.suggest(written, call));
}

/** The whole address of the suggestion that the person chose. */
export async function completeAddress(
  scope: VaultScope,
  draft: AddressDraft,
  id: string,
): Promise<Outcome<string>> {
  if (!isAddressId(id)) return { value: null, stop: false };
  return ask(scope, draft, true, (call) => provider.complete(id, call));
}

export interface AddressView {
  readonly on: boolean;
  /** Only for the owner. */
  readonly owner: {
    readonly installation: string;
    /** The key that is saved, accepted or not. */
    readonly reference: string | null;
    readonly by: string | null;
    readonly at: string | null;
    readonly used: number;
    readonly limit: number;
    readonly problem: "refused" | "quota" | null;
    readonly problemAt: string | null;
  } | null;
}

/** Null while the plugin is not on, and in a database before 0164. */
export async function readAddressView({
  business,
  companyId,
  actor,
}: VaultScope): Promise<AddressView | null> {
  try {
    return await asViewer(business, companyId, actor, async (client) => {
      const { rows } = await client.query<{ view: AddressView | null }>(
        "select weft.address_view($1) as view",
        [provider.notice],
      );
      return rows[0]?.view ?? null;
    });
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: string };
    if (code === "42883" && message?.includes("weft.address_view(")) return null;
    throw error;
  }
}

/** The owner accepts the notice for the key `reference`, or with null switches it off. */
export async function switchAddresses(
  { business, companyId, actor }: VaultScope,
  reference: string | null,
): Promise<boolean> {
  return asViewer(business, companyId, actor, async (client) => {
    const { rows } = await client.query<{ done: boolean }>(
      "select weft.address_switch($1,$2) as done",
      [reference, reference === null ? null : provider.notice],
    );
    return rows[0]?.done === true;
  });
}

export const ADDRESS_CONNECTOR = { id: provider.connector.id, origin: provider.origin } as const;
