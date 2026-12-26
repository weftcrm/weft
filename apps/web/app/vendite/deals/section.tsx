// SPDX-License-Identifier: AGPL-3.0-only
import type { Deal, DealStage } from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { badgeClass } from "../../../lib/contact-statuses";
import { Icon } from "../../../ui/icon";
import { Input } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { createDealAction } from "./actions";
import { dealStageName } from "./names";

const CODES = ["created", "moved", "won", "invalid", "denied", "unavailable"] as const;

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Deals of one contact. No data-rows: hidden panels must not take J and K. */
export function ContactDeals({
  t,
  contactId,
  deals,
  stages,
  canCreate,
  notice,
}: {
  t: Translate;
  contactId: string;
  deals: readonly Deal[];
  stages: readonly DealStage[];
  canCreate: boolean;
  notice: string | string[] | undefined;
}) {
  const code = CODES.find((item) => item === one(notice));
  const bad = code === "invalid" || code === "denied" || code === "unavailable";
  return (
    <section className="room__section" id="deals" tabIndex={-1}>
      <div className="deal-contact-heading">
        <h2 className="room__heading">{t("contacts.deals")}</h2>
        <a className="button" href={`/vendite/deals?contact=${contactId}`}>
          <Icon name="deal" />
          {t("deals.open")}
        </a>
      </div>
      {code ? (
        <p className={bad ? "form__error" : "form__notice"} role="status">
          {t(`deals.notice.${code}`)}
        </p>
      ) : null}
      {deals.length === 0 ? <p className="room__text">{t("deals.empty")}</p> : null}
      <ul className="deal-list">
        {deals.map((deal) => {
          const stage = stages.find((item) => item.id === deal.stageId);
          return (
            <li key={deal.id}>
              <a href={`/vendite/deals?contact=${contactId}&deal=${deal.id}`}>{deal.title}</a>
              {stage ? (
                <>
                  {" "}
                  <span className={badgeClass(stage.colour)}>{dealStageName(t, stage)}</span>
                </>
              ) : null}
              {stage?.type === "won" && deal.orderCancelled ? (
                <span className={badgeClass("gray")}>{t("quotes.status.orderCancelled")}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {canCreate ? (
        <form
          className="form form--inline deal-create"
          action={createDealAction}
          data-quick-submit=""
        >
          <input type="hidden" name="from" value="contact" />
          <input type="hidden" name="contact" value={contactId} />
          <Input name="title" label={t("deals.titleField")} autoComplete="off" maxLength={80} />
          <Submit label={t("deals.create")} primary />
        </form>
      ) : null}
    </section>
  );
}
