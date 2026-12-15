// SPDX-License-Identifier: AGPL-3.0-only
import type { DealStage } from "@weft/core";
import type { Translate } from "../../../i18n/translate";

const READY = ["new", "proposal", "won", "lost"] as const;
type ReadyStage = (typeof READY)[number];

function isReady(key: string | null): key is ReadyStage {
  return key !== null && (READY as readonly string[]).includes(key);
}

export function dealStageName(t: Translate, stage: Pick<DealStage, "label" | "readyKey">): string {
  if (stage.label) return stage.label;
  if (isReady(stage.readyKey)) return t(`deals.stage.${stage.readyKey}`);
  return t("deals.stage.custom");
}

export function dealStageOption(
  t: Translate,
  stage: DealStage,
  stages: readonly DealStage[],
): string {
  const name = dealStageName(t, stage);
  if (stage.parentId === null) return name;
  const parent = stages.find((item) => item.id === stage.parentId);
  return parent === undefined ? name : `${dealStageName(t, parent)} / ${name}`;
}

/** The first-level column a deal sits in, including when its stage is a sub-stage. */
export function dealColumnId(stageId: string, stages: readonly DealStage[]): string {
  const stage = stages.find((item) => item.id === stageId);
  return stage?.parentId ?? stage?.id ?? stageId;
}
