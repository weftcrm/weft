// SPDX-License-Identifier: AGPL-3.0-only
"use server";
import { changeAssistants } from "@weft/core/assistants";
import { cookies, headers } from "next/headers";
import { instanceCompanyId } from "../lib/company";
import { businessPool } from "../lib/database";
import { personOf, readSession, refuseRestricted } from "../lib/visitor";
import { isLocale, LOCALE_COOKIE } from "./locale";

const ONE_YEAR_IN_SECONDS = 60 * 60 * 24 * 365;

/**
 * Remembers the language picked in Settings. Setting the cookie makes Next.js
 * render the page again, now in that language. A value that is not a
 * supported language changes nothing.
 *
 * The cookie holds only a language code, no secret: it is HTTP-only because
 * no script needs it, and `lax` so it travels on ordinary navigation.
 */
export async function setLocale(form: FormData): Promise<void> {
  await refuseRestricted(await headers());
  const locale = form.get("locale");
  if (!isLocale(locale)) return;
  const company = instanceCompanyId(),
    pool = businessPool();
  if (company && pool) {
    const actor = personOf(await readSession(await headers()));
    if (actor)
      await changeAssistants(pool, company, actor, { locale }).catch((error) => {
        if (error.code !== "42883") throw error;
      });
  }
  (await cookies()).set(LOCALE_COOKIE, locale, {
    path: "/",
    maxAge: ONE_YEAR_IN_SECONDS,
    sameSite: "lax",
    httpOnly: true,
  });
}
