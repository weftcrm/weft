// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import type { PluginManifest } from "@weft/plugin-manifest";
import { sha256 } from "../plugin-runner/artefact-store.ts";

/** A card without `data.touches`, which describes and gives no right. All the rest stays. */
function withoutTouches(manifest: PluginManifest) {
  const { touches: _touches, ...data } = manifest.data;
  return { ...manifest, data };
}

/**
 * Whether two cards are the same release. The card of an installation is never written again,
 * because a write forgets the keys of its connectors: a card from before the lists stays valid.
 */
export function sameRelease(stored: PluginManifest, current: PluginManifest): boolean {
  return isDeepStrictEqual(withoutTouches(stored), withoutTouches(current));
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : typeof value === "object" && value !== null
      ? Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, item]) => [key, sorted(item)])
      : value;

/** The same comparison against a release whose card is not at hand. The key order says nothing. */
export function releaseCard(manifest: PluginManifest): string {
  return sha256(JSON.stringify(sorted(JSON.parse(JSON.stringify(withoutTouches(manifest))))));
}
