// SPDX-License-Identifier: AGPL-3.0-only
import { requestTranslator } from "../../../i18n/request";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { ForgottenValues } from "../custom/values";

// Unknown and inaccessible records must have the same title, text and links.
export default async function ContactNotFound() {
  const t = await requestTranslator();
  return (
    <Room
      variant="record"
      title={t("missing.title")}
      intro={t("contacts.missing.hint")}
      before={
        <nav className="record-breadcrumb" aria-label={t("contacts.title")}>
          <a href="/contacts">{t("contacts.title")}</a>
          <span aria-hidden="true">/</span>
          <strong>{t("contacts.missing")}</strong>
        </nav>
      }
      leading={
        <span className="empty__mark">
          <Icon name="search" size={22} />
        </span>
      }
      actions={
        <div className="record-missing">
          <a href="/contacts" className="button button--primary">
            <Icon name="arrow-left" size={16} />
            {t("contacts.back")}
          </a>
          <a href="/" className="button">
            {t("nav.home")}
          </a>
        </div>
      }
    >
      <ForgottenValues text={t("custom.contactGone")} />
    </Room>
  );
}
