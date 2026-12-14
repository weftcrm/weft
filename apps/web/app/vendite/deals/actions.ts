// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionDeniedError,
  createDeal,
  createDealStage,
  DealDeniedError,
  DealInputError,
  markContactCustomer,
  moveDeal,
  moveDealStage,
  renameDealStage,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { logEvent } from "../../../lib/log";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

function uuid(value: string): string | undefined {
  return UUID.test(value) ? value : undefined;
}

/** A fixed code on the contact page or the deals page. Never a typed path. */
function dealsBack(form: FormData, code: string, dealId = ""): string {
  const contact = uuid(text(form, "contact"));
  if (text(form, "from") === "contact" && contact) {
    return `/contacts/${contact}?deal=${code}#deals`;
  }
  const view = text(form, "view") === "list" ? "list" : "board";
  const params = new URLSearchParams({ view, code });
  const filter = uuid(text(form, "filter"));
  if (filter) params.set("contact", filter);
  const focus = uuid(dealId);
  if (focus) params.set("deal", focus);
  if (text(form, "stages") === "1") params.set("stages", "1");
  return `/vendite/deals?${params.toString()}`;
}

function refused(error: unknown): "invalid" | "denied" | "unavailable" {
  if (error instanceof DealInputError) return "invalid";
  if (error instanceof DealDeniedError || error instanceof ActionDeniedError) return "denied";
  logEvent("deal.failed", error);
  return "unavailable";
}

/** Creates a deal on the named contact. The answer is a fixed code. */
export async function createDealAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "created";
  let id = "";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      id = await createDeal(pool, companyId, person, text(form, "contact"), text(form, "title"));
    } catch (error) {
      code = refused(error);
    }
  }
  redirect(dealsBack(form, code, id));
}

/**
 * Moves a deal. A destination whose type is won also runs the core customer
 * action. The deal row never writes the contact.
 */
export async function moveDealAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const dealId = text(form, "deal");
  let code = "moved";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      const result = await moveDeal(pool, companyId, person, dealId, text(form, "stage"));
      if (result.type === "won") {
        await markContactCustomer(pool, companyId, person, result.contactId);
        code = "won";
      }
    } catch (error) {
      code = refused(error);
    }
  }
  redirect(dealsBack(form, code, dealId));
}

/** Adds a stage. A parent copies its type, so a chosen type is ignored then. */
export async function createDealStageAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "created";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    const parent = text(form, "parent");
    try {
      await createDealStage(
        pool,
        companyId,
        person,
        parent === "" ? text(form, "type") : "",
        parent,
        text(form, "label"),
        text(form, "colour"),
      );
    } catch (error) {
      code = refused(error);
    }
  }
  redirect(dealsBack(form, code));
}

/** Renames a stage or returns a ready stage to its translated name. */
export async function renameDealStageAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "moved";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await renameDealStage(
        pool,
        companyId,
        person,
        text(form, "stage"),
        text(form, "label"),
        text(form, "colour"),
      );
    } catch (error) {
      code = refused(error);
    }
  }
  redirect(dealsBack(form, code));
}

/** Moves a stage up or down among its siblings. */
export async function moveDealStageAction(form: FormData): Promise<void> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const person = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  let code = "moved";
  if (pool === undefined || companyId === undefined) code = "unavailable";
  else {
    try {
      await moveDealStage(pool, companyId, person, text(form, "stage"), text(form, "direction"));
    } catch (error) {
      code = refused(error);
    }
  }
  redirect(dealsBack(form, code));
}
