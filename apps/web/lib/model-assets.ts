// SPDX-License-Identifier: AGPL-3.0-only
import type { PrivateAssetSummary } from "@weft/core";
import type { ModelBlock } from "@weft/plugin-ui";

// Both the tab and the geometry endpoint must resolve the same visible contact asset.
export type ModelChoice = Pick<PrivateAssetSummary, "id" | "displayName" | "authorNotRecorded">;
export type ModelChoices = Readonly<Record<number, readonly ModelChoice[]>>;
export function modelChoices(
  assets: readonly PrivateAssetSummary[],
  block: ModelBlock,
): ModelChoice[] {
  return assets
    .filter((asset) =>
      block.assetId
        ? asset.id === block.assetId
        : asset.displayName.toLowerCase().endsWith(`.${block.format}`),
    )
    .map(({ id, displayName, authorNotRecorded }) => ({
      id,
      displayName,
      ...(authorNotRecorded ? { authorNotRecorded } : {}),
    }));
}
