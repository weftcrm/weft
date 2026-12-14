// SPDX-License-Identifier: AGPL-3.0-only
import { requestTranslator } from "../../../i18n/request";

/** Shown while the contacts list is still loading. */
export default async function ContactsLoading() {
  const t = await requestTranslator();
  return (
    <p className="room__text" aria-busy="true">
      {t("contacts.loading")}
    </p>
  );
}
