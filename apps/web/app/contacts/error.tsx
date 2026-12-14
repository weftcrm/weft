// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useRouter } from "next/navigation";
import { startTransition, useEffect, useState } from "react";
import { isLocale, SOURCE_LOCALE } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { Icon } from "../../ui/icon";
import { command } from "../../ui/page-commands";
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
    <Room variant="directory" title={t("contacts.title")} intro="">
      <div className="empty">
        <span className="empty__mark">
          <Icon name="alert" size={22} />
        </span>
        <strong>{t("contacts.error.load")}</strong>
        <p role="alert">{t("contacts.error.load.hint")}</p>
        <button
          className="button button--primary"
          type="button"
          {...command("retry", t("contacts.error.retry"), "R")}
          onClick={() => {
            startTransition(() => {
              router.refresh();
              reset();
            });
          }}
        >
          <Icon name="refresh" />
          {t("contacts.error.retry")}
          <span className="keys" aria-hidden="true">
            <kbd className="kbd">R</kbd>
          </span>
        </button>
      </div>
    </Room>
  );
}
