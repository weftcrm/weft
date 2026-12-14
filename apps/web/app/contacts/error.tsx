// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useEffect, useState } from "react";
import { isLocale, SOURCE_LOCALE } from "../../i18n/locale";
import { translator } from "../../i18n/translate";

/** The list failed to render. The message stays generic: no request id and no error text. */
export default function ContactsError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const [locale, setLocale] = useState(SOURCE_LOCALE);
  useEffect(() => {
    const lang = document.documentElement.lang;
    if (isLocale(lang)) setLocale(lang);
  }, []);
  const t = translator(locale);
  return (
    <div className="empty" role="alert">
      <strong>{t("contacts.error.load")}</strong>
      <p>{t("contacts.error.load.hint")}</p>
      <button className="button" type="button" onClick={() => reset()}>
        {t("contacts.error.retry")}
      </button>
    </div>
  );
}
