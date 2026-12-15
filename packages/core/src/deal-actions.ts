// SPDX-License-Identifier: AGPL-3.0-only
// Deal actions (S34). A move can be undone while the deal is still on the
// stage that move chose. Creating a deal, and editing the stage list, cannot:
// removing a stage is a later slice, and a rename is replaced by renaming again.

import type { ActionDef } from "./actions.ts";
import { requireSalesBarrier } from "./quote-gate.ts";

export const DEAL_CREATED = "core.deal.created";
export const DEAL_MOVED = "core.deal.moved";
export const DEAL_STAGE_CREATED = "core.deal_stage.created";
export const DEAL_STAGE_CHANGED = "core.deal_stage.changed";
export const DEAL_STAGE_MOVED = "core.deal_stage.moved";

export const DEAL_CREATED_REF = `${DEAL_CREATED}@1`;
export const DEAL_MOVED_REF = `${DEAL_MOVED}@1`;
export const DEAL_STAGE_CREATED_REF = `${DEAL_STAGE_CREATED}@1`;
export const DEAL_STAGE_CHANGED_REF = `${DEAL_STAGE_CHANGED}@1`;
export const DEAL_STAGE_MOVED_REF = `${DEAL_STAGE_MOVED}@1`;

const KEEP = { keepDays: 365 } as const;
const STAGE_STAYS =
  "Removing a stage is a later slice. Rename it again to replace a name or a colour.";

export interface DealMoveOutput {
  readonly fromStageId: string;
  readonly stageId: string;
  readonly contactId: string;
  readonly type: string;
  readonly changed: boolean;
}

function moved(previous: readonly string[] | null): DealMoveOutput {
  const [fromStageId, stageId, contactId, type, changed] = previous ?? [];
  return {
    fromStageId: fromStageId ?? "",
    stageId: stageId ?? "",
    contactId: contactId ?? "",
    type: type ?? "",
    changed: changed === "t",
  };
}

const DEAL_CREATED_ACTION: ActionDef<{ id: string; contactId: string; title: string }> = {
  id: DEAL_CREATED,
  version: 1,
  target: "deal",
  allow: { system: [], grant: { resource: "deal", operation: "create", fields: ["title"] } },
  undo: {
    kind: "none",
    reason: "Once it exists, a deal is moved and won; removing one is a later slice.",
  },
  content: KEEP,
  statements: {
    create_deal: "select weft.deal_create($1, $2, $3, $4) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("create_deal", [
      call.callId,
      call.target.id,
      call.input.contactId,
      call.input.title,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const DEAL_MOVED_ACTION: ActionDef<{ stageId: string }, DealMoveOutput> = {
  id: DEAL_MOVED,
  version: 1,
  target: "deal",
  allow: { system: [], grant: { resource: "deal", operation: "update", fields: ["stage"] } },
  undo: { kind: "inverse", action: DEAL_MOVED_REF },
  content: KEEP,
  statements: {
    move_deal: "select weft.deal_move($1, $2, $3) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("move_deal", [
      call.callId,
      call.target.id,
      call.input.stageId,
    ]);
    const previous = written.rows[0]?.previous ?? [];
    const output = moved(previous);
    // The sixth value is t when the destination is won and the contact is not
    // a customer yet. The registry runs that action in this same transaction.
    // Follow stays inside the core. Opening it to plugins is a later decision.
    if (previous[5] !== "t" || output.contactId === "") {
      return { output, content: { previous } };
    }
    return {
      output,
      content: { previous },
      follow: [
        {
          action: "core.contact.became_customer@1",
          target: { kind: "contact", id: output.contactId },
          input: {},
        },
      ],
    };
  },
};

const DEAL_STAGE_CREATED_ACTION: ActionDef<{
  id: string;
  type: string | null;
  parentId: string | null;
  label: string;
  colour: string;
}> = {
  id: DEAL_STAGE_CREATED,
  version: 1,
  target: "deal_stage",
  allow: {
    system: [],
    grant: { resource: "deal_stage", operation: "create", fields: ["label", "colour"] },
  },
  undo: { kind: "none", reason: STAGE_STAYS },
  content: KEEP,
  statements: {
    create_stage: "select weft.deal_stage_create($1, $2, $3, $4, $5, $6) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("create_stage", [
      call.callId,
      call.target.id,
      call.input.type,
      call.input.parentId,
      call.input.label,
      call.input.colour,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const DEAL_STAGE_CHANGED_ACTION: ActionDef<{ label: string; colour: string }> = {
  id: DEAL_STAGE_CHANGED,
  version: 1,
  target: "deal_stage",
  allow: {
    system: [],
    grant: { resource: "deal_stage", operation: "update", fields: ["label", "colour"] },
  },
  undo: { kind: "none", reason: "Rename the stage again." },
  content: KEEP,
  statements: {
    change_stage: "select weft.deal_stage_change($1, $2, $3, $4) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("change_stage", [
      call.callId,
      call.target.id,
      call.input.label,
      call.input.colour,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

const DEAL_STAGE_MOVED_ACTION: ActionDef<{ direction: string }> = {
  id: DEAL_STAGE_MOVED,
  version: 1,
  target: "deal_stage",
  allow: {
    system: [],
    grant: { resource: "deal_stage", operation: "update", fields: ["position"] },
  },
  undo: { kind: "none", reason: "Move the stage again." },
  content: KEEP,
  statements: {
    move_stage: "select weft.deal_stage_move($1, $2, $3) as previous",
  },
  async run(data, call) {
    await requireSalesBarrier();
    const written = await data.run<{ previous: string[] | null }>("move_stage", [
      call.callId,
      call.target.id,
      call.input.direction,
    ]);
    return { content: { previous: written.rows[0]?.previous ?? [] } };
  },
};

export const DEAL_ACTIONS = Object.freeze([
  DEAL_CREATED_ACTION,
  DEAL_MOVED_ACTION,
  DEAL_STAGE_CHANGED_ACTION,
  DEAL_STAGE_CREATED_ACTION,
  DEAL_STAGE_MOVED_ACTION,
]);
