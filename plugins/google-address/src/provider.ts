// SPDX-License-Identifier: AGPL-3.0-only
// Address suggestions from Google: Places API (New), Autocomplete and Place Details. This file
// builds the two requests and reads the two answers. Rights, limits and the key stay in the core.
import settings from "../views/settings.json" with { type: "json" };

export { settings };

export interface AddressSuggestion {
  readonly id: string;
  readonly text: string;
}

/** Why there is no answer. "away" is slow, down or not readable: nobody can act on it. */
export type AddressProblem = "refused" | "quota" | "away";
export type AddressAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly problem: AddressProblem };

interface Call {
  readonly key: string;
  /** One for each address: the provider counts the searches and the choice together. */
  readonly session: string;
  readonly language: string;
  readonly transport: typeof fetch;
  readonly signal?: AbortSignal | undefined;
}

/** What another provider would have to give. */
export interface AddressProvider {
  readonly plugin: string;
  readonly connector: { readonly id: string; readonly secretRef: string };
  readonly origin: string;
  /** The version of what the owner reads before switching on. */
  readonly notice: string;
  suggest(text: string, call: Call): Promise<AddressAnswer<AddressSuggestion[]>>;
  /** The whole address of a suggestion. */
  complete(id: string, call: Call): Promise<AddressAnswer<string>>;
}

/** Longer than this and the person has already written it. */
const PATIENCE_MS = 3000;
const SUGGESTIONS = 5;
const LONGEST = 500;
/** About three times five suggestions of the longest kind. */
const MAX_BYTES = 32 * 1024;
const ORIGIN = "https://places.googleapis.com";

function line(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text !== "" && text.length <= LONGEST && !/\p{Cc}/u.test(text) ? text : null;
}

/** The body, counted as it comes out of its compression. The signal of the request ends it too. */
async function bodyOf(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let left = MAX_BYTES;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      left -= value.byteLength;
      if (left < 0) throw new RangeError("The answer is too long");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Without this the rest would go on arriving.
    void reader.cancel().catch(() => {});
  }
}

async function ask<T>(
  path: string,
  fields: string,
  { key, transport, signal }: Call,
  body: object | null,
  read: (answer: unknown) => T | null,
): Promise<AddressAnswer<T>> {
  try {
    const patience = AbortSignal.timeout(PATIENCE_MS);
    const response = await transport(ORIGIN + path, {
      method: body === null ? "GET" : "POST",
      headers: {
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": fields,
        ...(body !== null && { "Content-Type": "application/json" }),
      },
      ...(body !== null && { body: JSON.stringify(body) }),
      cache: "no-store",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, patience]) : patience,
    });
    if (response.status === 429) return { ok: false, problem: "quota" };
    // Google answers 400 to a key that is not valid, and also to a text that it does not take.
    const badKey = response.status === 400 && /"API_KEY_INVALID"/.test(await bodyOf(response));
    if (badKey || [401, 403].includes(response.status)) return { ok: false, problem: "refused" };
    const value = response.ok ? read(JSON.parse(await bodyOf(response))) : null;
    return value === null ? { ok: false, problem: "away" } : { ok: true, value };
  } catch {
    // The error may quote the request, and the request has the key.
    return { ok: false, problem: "away" };
  }
}

export const googlePlaces: AddressProvider = {
  plugin: "com.weft.google-address",
  connector: { id: "google_places", secretRef: "google_places_key" },
  origin: ORIGIN,
  notice: settings.notice,
  suggest(text, call) {
    return ask(
      "/v1/places:autocomplete",
      "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text",
      call,
      {
        input: text,
        sessionToken: call.session,
        languageCode: call.language,
        includedPrimaryTypes: ["street_address", "premise", "subpremise", "route"],
      },
      (answer) => {
        // Without a match Google sends an empty object.
        const found = (answer as { suggestions?: unknown } | null)?.suggestions ?? [];
        if (!Array.isArray(found)) return null;
        return found
          .flatMap((item) => {
            const { placeId, text: shown } = item?.placePrediction ?? {};
            const words = line(shown?.text);
            return isAddressId(placeId) && words !== null ? [{ id: placeId, text: words }] : [];
          })
          .slice(0, SUGGESTIONS);
      },
    );
  },
  complete(id, call) {
    if (!isAddressId(id)) throw new RangeError("Invalid address id");
    const query = new URLSearchParams({
      languageCode: call.language,
      sessionToken: call.session,
    });
    return ask(`/v1/places/${id}?${query}`, "formattedAddress", call, null, (answer) =>
      line((answer as { formattedAddress?: unknown } | null)?.formattedAddress),
    );
  },
};

/** It becomes a part of an address of the provider, so nothing else may pass. */
export function isAddressId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(value);
}
