// SPDX-License-Identifier: AGPL-3.0-only
import { requestTranslator } from "../i18n/request";
import { Icon } from "../ui/icon";
import { Room } from "../ui/room";

// Use the same message for unknown links and records outside the viewer's scope.
export default async function NotFound() {
  const t = await requestTranslator();
  return (
    <Room
      title={t("missing.title")}
      intro={t("missing.hint")}
      leading={
        <span className="empty__mark">
          <Icon name="search" size={22} />
        </span>
      }
    >
      <a href="/" className="button button--primary">
        <Icon name="arrow-left" size={16} />
        {t("nav.home")}
      </a>
    </Room>
  );
}
