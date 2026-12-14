// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useRouter } from "next/navigation";
import { startTransition, useEffect, useState } from "react";
import { isLocale, SOURCE_LOCALE } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { Room } from "../../ui/room";

/** The list failed to render. The message stays generic: no request id and no error text. */
export default function ContactsError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const router = useRouter();
  const [locale, setLocale] = useState(SOURCE_LOCALE);
  useEffect(() => {
    const lang = document.documentElement.lang;
    if (isLocale(lang)) setLocale(lang);
  }, []);
  const t = translator(locale);
  return (
    <Room title={t("contacts.error.load")} intro="">
      <div className="empty">
        <p role="alert">{t("contacts.error.load.hint")}</p>
        <button
          className="button button--primary"
          type="button"
          onClick={() => {
            startTransition(() => {
              router.refresh();
              reset();
            });
          }}
        >
          {t("contacts.error.retry")}
        </button>
      </div>
    </Room>
  );
}
