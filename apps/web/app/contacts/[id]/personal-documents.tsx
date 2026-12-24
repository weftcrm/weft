// SPDX-License-Identifier: AGPL-3.0-only
// The personal documents of one contact that this person may open now. Each opens on a page of
// its own. A contact without one has no empty section.
import type { PersonalDocumentEntry } from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import { translator } from "../../../i18n/translate";
import { contactPath } from "../../../lib/contacts";

export function PersonalDocuments({
  locale,
  contact,
  documents,
  time,
}: {
  locale: Locale;
  contact: string;
  documents: readonly PersonalDocumentEntry[];
  time: Intl.DateTimeFormat;
}) {
  if (documents.length === 0) return null;
  const t = translator(locale);
  return (
    <section className="room__section" id="documents" aria-labelledby="contact-documents">
      <h2 className="room__heading" id="contact-documents">
        {t("contacts.documents")}
      </h2>
      <p className="room__text">{t("contacts.documents.hint")}</p>
      <ul className="notes">
        {documents.map((item) => {
          const date = time.format(item.created_at);
          return (
            <li key={item.id} className="notes__item">
              <p className="notes__body">
                <a
                  href={`${contactPath(contact)}/documents/${item.id}`}
                  aria-label={t("contacts.documents.open", { title: item.title[locale], date })}
                >
                  {item.title[locale]}
                </a>
              </p>
              <p className="notes__meta">
                {date}
                {item.lang === locale
                  ? null
                  : ` · ${t(`contacts.documents.language.${item.lang}`)}`}
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
