// SPDX-License-Identifier: AGPL-3.0-only
// The language of the request being rendered. Server only: it reads the
// request's cookies and headers.
import { cookies, headers } from "next/headers";
import { LOCALE_COOKIE, type Locale, resolveLocale } from "./locale";
import { type Translate, translator } from "./translate";

export async function requestLocale(): Promise<Locale> {
  const [cookieStore, headerList] = await Promise.all([cookies(), headers()]);
  return resolveLocale({
    cookie: cookieStore.get(LOCALE_COOKIE)?.value,
    acceptLanguage: headerList.get("accept-language"),
  });
}

/** The translator for the request's language. */
export async function requestTranslator(): Promise<Translate> {
  return translator(await requestLocale());
}
