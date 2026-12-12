// SPDX-License-Identifier: AGPL-3.0-only
// The attributes of the root element for the request's person (slice S24b),
// as JSON: the company theme and the person's own mode and shortcut switch,
// as every page draws them. The root layout survives a navigation inside the
// app, so a page opened before someone applied a new theme would keep the old
// one; RootAppearance asks here at each navigation and writes the answer on
// the root element. Only a full session reaches it (proxy.ts); it answers
// what weft.appearance_for() answers to that session, never stored. When the
// read does not answer, it says so (503, "unavailable") instead of answering
// the default, and the page keeps what it drew.
import { rootAttributes } from "../../lib/appearance";
import { readAppearanceState } from "./read";

export const dynamic = "force-dynamic";

const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

export async function GET(): Promise<Response> {
  const read = await readAppearanceState();
  if (read.state !== "person") {
    return Response.json({ unavailable: true }, { status: 503, headers: HEADERS });
  }
  return Response.json({ attributes: rootAttributes(read.appearance) }, { headers: HEADERS });
}
