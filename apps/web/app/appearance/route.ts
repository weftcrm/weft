// SPDX-License-Identifier: AGPL-3.0-only
// The attributes of the root element for the request's person (slice S24b),
// as JSON: the company theme and the person's own mode and shortcut switch,
// as every page draws them. The root layout survives a navigation inside the
// app, so a page opened before someone applied a new theme would keep the old
// one; RootAppearance asks here at each navigation and writes the answer on
// the root element. Only a full session reaches it (proxy.ts); it answers
// what weft.appearance_for() answers to that session, never stored.
import { rootAttributes } from "../../lib/appearance";
import { readRequestAppearance } from "./read";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const appearance = await readRequestAppearance();
  return Response.json(
    { attributes: rootAttributes(appearance) },
    { headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } },
  );
}
