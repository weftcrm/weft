// SPDX-License-Identifier: AGPL-3.0-only
"use server";

import {
  ActionFailedError,
  changeQuoteEditions,
  quoteWritesOpen,
  readPrintSettings,
} from "@weft/core";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { refuseRestricted, requirePerson } from "../../../lib/visitor";
import { editionProfile } from "../access";
import { editionFor } from "./review";

const path = "/vendite/editions";

export async function decideEdition(form: FormData) {
  const request = await headers();
  await refuseRestricted(request);
  const person = await requirePerson(request);
  const company = instanceCompanyId();
  const pool = businessPool();
  if (!company || !pool) notFound();
  const profile = await editionProfile(person);
  if (profile === undefined) notFound();
  const locale = form.get("locale");
  if (!profile || (locale !== "it" && locale !== "en") || form.get("confirm") !== "yes") {
    redirect(`${path}?notice=changed`);
  }
  const settings = await readPrintSettings(pool, company, person);
  if (!settings) notFound();
  const { counter, expected, reviewed, revision, complete } = editionFor(profile, settings, locale);
  if (
    form.get("revision") !== revision ||
    form.get("operation") !== (expected ? "revoke" : "approve") ||
    (!expected && !complete)
  ) {
    redirect(`${path}?notice=changed`);
  }
  if (!(await quoteWritesOpen(pool, company, person))) redirect(`${path}?notice=off`);
  try {
    // The core compares the reviewed values, approval ID and counter again under lock.
    await changeQuoteEditions(
      pool,
      company,
      person,
      expected
        ? { operation: "revoke", locale, counter, expected }
        : { operation: "approve", locale, counter, expected, reviewed },
    );
  } catch (error) {
    const cause = error instanceof ActionFailedError ? error.cause : error;
    const code = (cause as { code?: string } | null)?.code;
    if (code === "42501") notFound();
    if (code === "P0004" || code === "22023") redirect(`${path}?notice=changed`);
    if (code === "55000" || code === "sales_off") redirect(`${path}?notice=off`);
    redirect(`${path}?notice=unknown`);
  }
  redirect(`${path}?updated=${locale}`);
}
