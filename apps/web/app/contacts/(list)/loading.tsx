// SPDX-License-Identifier: AGPL-3.0-only
import { requestTranslator } from "../../../i18n/request";
import { Room } from "../../../ui/room";

/** Shown while the contacts list is still loading. */
export default async function ContactsLoading() {
  const t = await requestTranslator();
  return (
    <Room variant="directory" title={t("contacts.title")} intro="">
      <p className="empty" aria-busy="true">
        {t("contacts.loading")}
      </p>
    </Room>
  );
}
