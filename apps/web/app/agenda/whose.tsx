// SPDX-License-Identifier: AGPL-3.0-only
import type { Translate } from "../../i18n/translate";
import { agendaPath } from "../../lib/desk";
import { Select } from "../../ui/input";
import type { Shop } from "./read";

/** Whose work the Agenda shows: the reader's own, or the one of a whole shop. */
export function Whose({
  day,
  shop,
  shops,
  t,
}: {
  day: string;
  shop: string | null;
  shops: readonly Shop[];
  t: Translate;
}) {
  const [first] = shops;
  if (!first) return null;
  return (
    <div className="agenda__whose">
      <nav className="segmented" aria-label={t("agenda.whose")}>
        <a
          className="segmented__option"
          href={agendaPath(day)}
          aria-current={shop === null ? "true" : undefined}
        >
          {t("agenda.mine")}
        </a>
        <a
          className="segmented__option"
          href={agendaPath(day, shop ?? first.id)}
          aria-current={shop === null ? undefined : "true"}
        >
          {t("agenda.shop")}
        </a>
      </nav>
      {shop !== null && shops.length > 1 ? (
        <form className="form form--inline" action="/agenda" method="get">
          <input type="hidden" name="day" value={day} />
          <Select
            key={shop}
            name="shop"
            label={t("agenda.shop.which")}
            defaultValue={shop}
            options={shops.map(({ id, name }) => ({
              value: id,
              label: name ?? t("contacts.hidden"),
            }))}
          />
          <button className="button" type="submit">
            {t("agenda.shop.open")}
          </button>
        </form>
      ) : null}
    </div>
  );
}
