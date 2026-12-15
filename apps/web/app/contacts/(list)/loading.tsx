// SPDX-License-Identifier: AGPL-3.0-only
import { requestTranslator } from "../../../i18n/request";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";

/** Shown while the contacts list is still loading. */
export default async function ContactsLoading() {
  const t = await requestTranslator();
  return (
    <Room variant="directory" title={t("contacts.title")} intro="">
      <div className="directory-loading" aria-busy="true" role="status">
        <p>
          <Icon name="users" />
          {t("contacts.loading")}
        </p>
        <div aria-hidden="true">
          {Array.from({ length: 10 }, (_, index) => `row-${index}`).map((key) => (
            <span key={key}>
              <i />
              <i />
              <i />
              <i />
            </span>
          ))}
        </div>
      </div>
    </Room>
  );
}
