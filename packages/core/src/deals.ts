// SPDX-License-Identifier: AGPL-3.0-only
// Deals of a contact (S34). The database admits each change. Moving a deal
// onto a won stage runs core.contact.became_customer in the same transaction
// when the contact is not already a customer. The deal row does not write the
// contact. Undo of the move does not change the contact back.

import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { isContactStatusColour } from "./contact-statuses.ts";
import { asViewer } from "./contacts.ts";
import { performAction } from "./core-actions.ts";
import type { DealMoveOutput } from "./deal-actions.ts";
import {
  DEAL_CREATED_REF,
  DEAL_MOVED_REF,
  DEAL_STAGE_CHANGED_REF,
  DEAL_STAGE_CREATED_REF,
  DEAL_STAGE_MOVED_REF,
} from "./deal-actions.ts";
import { salesBarrierReady } from "./quote-gate.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: titles must not contain controls.
const TITLE = /^[^\u0000-\u001F\u007F]{1,80}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type DealStageType = "in_progress" | "won" | "lost";

export class DealInputError extends Error {
  readonly code = "invalid" as const;

  constructor(message: string) {
    super(message);
    this.name = "DealInputError";
  }
}

export class DealDeniedError extends Error {
  readonly code = "denied" as const;

  constructor() {
    super("the deal change is not allowed");
    this.name = "DealDeniedError";
  }
}

export interface Deal {
  readonly id: string;
  readonly contactId: string;
  readonly contactName: string;
  readonly stageId: string;
  readonly title: string;
  readonly createdAt: string;
  /** Whether this person may move the deal. A hint for the form, checked again on the move. */
  readonly canMove: boolean;
  readonly orderCancelled?: boolean;
}

export interface DealStage {
  readonly id: string;
  readonly parentId: string | null;
  readonly type: DealStageType;
  readonly readyKey: string | null;
  readonly label: string | null;
  readonly colour: string;
  readonly position: number;
}

export interface DealMove {
  readonly fromStageId: string;
  readonly stageId: string;
  readonly contactId: string;
  readonly type: DealStageType;
  readonly changed: boolean;
}

function titleOf(value: unknown): string {
  if (typeof value !== "string" || !TITLE.test(value) || value.trim() === "") {
    throw new DealInputError("a deal title is 1 to 80 characters without controls");
  }
  return value.trim();
}

function stageLabel(value: unknown): string {
  const label = titleOf(value);
  if (label.length > 60) throw new DealInputError("a stage name is 1 to 60 characters");
  return label;
}

function uuidOf(value: unknown, name: string): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new DealInputError(`${name} is required`);
  }
  return value;
}

function stageTypeOf(value: unknown): DealStageType {
  if (value === "in_progress" || value === "won" || value === "lost") return value;
  throw new DealInputError("a stage type is in_progress, won or lost");
}

function refusal(error: unknown): never {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  if (
    code === "42501" ||
    code === "55000" ||
    code === "sales_off" ||
    error instanceof ActionDeniedError ||
    cause instanceof ActionDeniedError
  ) {
    throw new DealDeniedError();
  }
  if (code === "22023" || code === "P0002" || code === "23514" || error instanceof DealInputError) {
    throw new DealInputError("the deal change was refused");
  }
  throw error;
}

function asMove(output: DealMoveOutput): DealMove {
  return {
    fromStageId: output.fromStageId,
    stageId: output.stageId,
    contactId: output.contactId,
    type: stageTypeOf(output.type),
    changed: output.changed,
  };
}

export async function createDeal(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: unknown,
  title: unknown,
): Promise<string> {
  const id = randomUUID();
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: DEAL_CREATED_REF,
      target: { kind: "deal", id },
      input: { id, contactId: uuidOf(contactId, "a contact"), title: titleOf(title) },
    });
  } catch (error) {
    refusal(error);
  }
  return id;
}

export async function moveDeal(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  dealId: unknown,
  stageId: unknown,
): Promise<DealMove> {
  try {
    const output = await performAction<DealMoveOutput>(pool, {
      companyId,
      actor,
      via: "web",
      action: DEAL_MOVED_REF,
      target: { kind: "deal", id: uuidOf(dealId, "a deal") },
      input: { stageId: uuidOf(stageId, "a stage") },
    });
    return asMove(output);
  } catch (error) {
    refusal(error);
  }
}

export async function createDealStage(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  type: unknown,
  parentId: unknown,
  label: unknown,
  colour: unknown,
): Promise<string> {
  const id = randomUUID();
  const parent =
    parentId === null || parentId === undefined || parentId === ""
      ? null
      : uuidOf(parentId, "a parent stage");
  if (!isContactStatusColour(colour)) {
    throw new DealInputError("a stage colour comes from the palette");
  }
  const stageType =
    parent === null
      ? stageTypeOf(type)
      : type === null || type === undefined || type === ""
        ? null
        : stageTypeOf(type);
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: DEAL_STAGE_CREATED_REF,
      target: { kind: "deal_stage", id },
      input: { id, type: stageType, parentId: parent, label: stageLabel(label), colour },
    });
  } catch (error) {
    refusal(error);
  }
  return id;
}

export async function renameDealStage(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  stageId: unknown,
  label: unknown,
  colour: unknown,
): Promise<void> {
  if (!isContactStatusColour(colour)) {
    throw new DealInputError("a stage colour comes from the palette");
  }
  const next = typeof label === "string" ? label : "";
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: DEAL_STAGE_CHANGED_REF,
      target: { kind: "deal_stage", id: uuidOf(stageId, "a stage") },
      input: { label: next === "" ? "" : stageLabel(next), colour },
    });
  } catch (error) {
    refusal(error);
  }
}

export async function moveDealStage(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  stageId: unknown,
  direction: unknown,
): Promise<void> {
  if (direction !== "up" && direction !== "down") {
    throw new DealInputError("a stage moves up or down");
  }
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: DEAL_STAGE_MOVED_REF,
      target: { kind: "deal_stage", id: uuidOf(stageId, "a stage") },
      input: { direction },
    });
  } catch (error) {
    refusal(error);
  }
}

interface DealRow {
  id: string;
  contact_id: string;
  contact_name: string;
  stage_id: string;
  title: string;
  created_at: Date | string;
  can_move: boolean;
  order_cancelled: boolean;
}

/** Reuse this hint within one render only. Write actions check again independently. */
export async function dealWritesOpen(pool: pg.Pool, companyId: string, actor: PersonActor) {
  return (
    (await salesBarrierReady()) &&
    asViewer(
      pool,
      companyId,
      actor,
      async (client) =>
        (
          await client.query<{ ready: boolean }>(
            "select weft.sales_available('sales.deals') as ready",
          )
        ).rows[0]?.ready === true,
    )
  );
}

export async function listDeals(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string | null,
  writableHint?: boolean,
): Promise<readonly Deal[]> {
  if (contactId !== null) uuidOf(contactId, "a contact");
  const writable = writableHint ?? (await dealWritesOpen(pool, companyId, actor));
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<DealRow>(
      `select d.*, cancelled.deal_id is not null as order_cancelled
         from weft.deals_for($1) d
         left join (select distinct q.deal_id from weft.quotes_for($1) q
                    where to_jsonb(q)->>'order_cancelled'='true' and q.deal_id is not null) cancelled on cancelled.deal_id=d.id`,
      [contactId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      contactId: row.contact_id,
      contactName: row.contact_name,
      stageId: row.stage_id,
      title: row.title,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      ...(row.order_cancelled ? { orderCancelled: true } : {}),
      canMove: writable && row.can_move === true,
    }));
  });
}

interface StageRow {
  id: string;
  parent_id: string | null;
  type: string;
  ready_key: string | null;
  label: string | null;
  colour: string;
  stage_position: number;
}

export async function listDealStages(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<readonly DealStage[]> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<StageRow>(
      `select id, parent_id, type, ready_key, label, colour, stage_position
         from weft.deal_stages_for()`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      type: stageTypeOf(row.type),
      readyKey: row.ready_key,
      label: row.label,
      colour: row.colour,
      position: row.stage_position,
    }));
  });
}

/** Whether this person holds a deal or deal-stage read bundle. Stage names need it. */
export async function mayReadDeals(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
): Promise<boolean> {
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ may: boolean }>("select weft.may_read_deals() as may");
    return result.rows[0]?.may === true;
  });
}

/** Whether this person may add a deal on the contact. A merged contact is false. */
export async function mayCreateDeal(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  writableHint?: boolean,
): Promise<boolean> {
  uuidOf(contactId, "a contact");
  if (!(writableHint ?? (await dealWritesOpen(pool, companyId, actor)))) return false;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ may: boolean }>("select weft.may_create_deal($1) as may", [
      contactId,
    ]);
    return result.rows[0]?.may === true;
  });
}

export async function managesDealStages(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  writableHint?: boolean,
): Promise<boolean> {
  if (!(writableHint ?? (await dealWritesOpen(pool, companyId, actor)))) return false;
  return asViewer(pool, companyId, actor, async (client) => {
    const result = await client.query<{ manages: boolean }>(
      "select weft.manages_deal_stages() as manages",
    );
    return result.rows[0]?.manages === true;
  });
}
