// SPDX-License-Identifier: AGPL-3.0-only
import { notificationId, reviewConfirmation } from "@weft/core";
import { requestLocale } from "../../../i18n/request";
import { type MessageKey, translator } from "../../../i18n/translate";
import { actorLabel } from "../../../lib/actor-label";
import { instanceCompanyId } from "../../../lib/company";
import { statusName } from "../../../lib/contact-statuses";
import { businessPool } from "../../../lib/database";
import { formatMinor } from "../../../lib/money";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { decideAction } from "./actions";

export const dynamic = "force-dynamic";

const renders = new Map<string, number>();
async function limitedReview(...args: Parameters<typeof reviewConfirmation>) {
  const person = args[2].id;
  if ((renders.get(person) ?? 0) >= 2) return null;
  renders.set(person, (renders.get(person) ?? 0) + 1);
  try {
    return await reviewConfirmation(...args);
  } finally {
    const left = (renders.get(person) ?? 1) - 1;
    if (left) renders.set(person, left);
    else renders.delete(person);
  }
}

export default async function ReviewPage({ params }: { params: Promise<{ id: string }> }) {
  const locale = await requestLocale(),
    t = translator(locale);
  const actor = await viewer(),
    pool = businessPool(),
    company = instanceCompanyId(),
    id = notificationId((await params).id);
  const review =
    actor && pool && company && id
      ? await limitedReview(pool, company, actor, id).catch(() => null)
      : null;
  const back = (
    <a href="/notifications" className="back">
      {t("notifications.back")}
    </a>
  );
  if (!review || !("view" in review) || !id) {
    return (
      <Room
        variant="notifications"
        before={back}
        title={t("confirm.title")}
        intro={
          review && !("view" in review) ? t(`confirm.${review.state}`) : t("confirm.unavailable")
        }
      />
    );
  }
  const { view } = review;
  const time = new Intl.DateTimeFormat(locale, {
    timeStyle: "long",
    timeZone: view.timeZone,
  }).format(new Date(review.expires));
  const { document: doc, proposed, price, rule, numbering, regime, item } = view;
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const region = (code: string | null) => {
    if (!code) return t("confirm.none");
    const name = /^[a-z]{2}$/.test(code)
      ? new Intl.DisplayNames(locale, { type: "region", fallback: "none" }).of(code.toUpperCase())
      : undefined;
    return (
      name ?? (
        <>
          {t("confirm.region")} · <bdi>{code}</bdi>
        </>
      )
    );
  };
  const series = (value: NonNullable<typeof numbering>["old"]) => (
    <>
      <br />
      {t("numbering.quote.legend")} · <bdi>{value.quotePrefix}</bdi> ·{" "}
      <bdi>{value.quoteTemplate}</bdi>
      <br />
      {t("numbering.order.legend")} · <bdi>{value.orderPrefix}</bdi> ·{" "}
      <bdi>{value.orderTemplate}</bdi>
    </>
  );
  const addition = proposed && !view.removed ? proposed.lines.at(-1) : undefined;
  const lineSummary = (line: NonNullable<typeof doc>["lines"][number]) => (
    <>
      {line.quantity} × <bdi>{line.text}</bdi>
      {line.money && (
        <>
          {" "}
          · {formatMinor(BigInt(line.money.grossMinor), locale)} {doc?.tax?.currency}
          {line.money.rateBps !== undefined && (
            <>
              {" · "}
              {t("confirm.tax")} {percent.format(line.money.rateBps / 10000)}
            </>
          )}
          {(line.money.discountBps > 0 || line.money.discountMinor) && (
            <>
              {" "}
              · {t("quotes.discount.label")}{" "}
              {line.money.discountMinor
                ? `${formatMinor(BigInt(line.money.discountMinor), locale)} ${doc?.tax?.currency}`
                : percent.format(line.money.discountBps / 10000)}
            </>
          )}
        </>
      )}
    </>
  );
  const assignments = (items: typeof view.before) =>
    items
      ?.map((item) =>
        item.ready_key ? t(`settings.team.role.${item.ready_key}` as MessageKey) : item.name,
      )
      .join(", ") || t("confirm.none");
  const roles =
    view.action === "core.contact.merged"
      ? (["confirm.keep", "confirm.absorb"] as const)
      : view.action === "core.contact.unmerged"
        ? (["confirm.keep", "confirm.restore"] as const)
        : null;
  const moved = Object.entries(view.moved ?? {}).filter(([, n]) => n > 0);
  const label =
    review.assistantKind === "key"
      ? actorLabel(
          t,
          {
            actorName: review.actorName ?? null,
            assistantKind: "key",
            assistantLabel: review.label,
          },
          "assist.key",
        )
      : review.label;
  return (
    <Room
      variant="notifications"
      before={back}
      title={t("confirm.title")}
      intro={t("confirm.intro", { label, time })}
    >
      <h2 className="room__heading">{t(`confirm.${view.action}`)}</h2>
      {price && (
        <>
          <p>
            <strong>
              <bdi>{price.product}</bdi> · <bdi>{price.variant}</bdi>
            </strong>
            <br />
            <bdi>{price.list}</bdi> ·{" "}
            {t(
              price.included ? "catalog.priceLists.vatIncluded" : "catalog.priceLists.vatExcluded",
            )}
          </p>
          <p>
            {t("confirm.before")} ·{" "}
            {price.old === null
              ? t("confirm.none")
              : formatMinor(BigInt(price.old), locale) + " " + price.currency}
            <br />
            {t("confirm.after")} ·{" "}
            <strong>
              {formatMinor(BigInt(price.amount), locale)} {price.currency}
            </strong>
          </p>
        </>
      )}
      {regime && (
        <p>
          {t("confirm.before")} · {region(regime.old)}
          <br />
          {t("confirm.after")} · <strong>{region(regime.next)}</strong>
          {!regime.verified && <> · {t("catalog.tax.unverified")}</>}
        </p>
      )}
      {numbering && (
        <>
          <p>
            {t("confirm.before")}
            {series(numbering.old)}
          </p>
          <p>
            <strong>{t("confirm.after")}</strong>
            {series(numbering.next)}
          </p>
        </>
      )}
      {rule && (
        <p>
          {t("confirm.before")} · {t(`quotes.rule.${rule.old}`)}
          <br />
          {t("confirm.after")} · <strong>{t(`quotes.rule.${rule.next}`)}</strong>
        </p>
      )}
      {view.title && (
        <p>
          <strong>
            {view.number} · {view.title}
          </strong>{" "}
          · {t("quotes.revision.label", { n: view.revision ?? 1 })}
        </p>
      )}
      {doc && (
        <>
          <ul>
            {doc.lines.map((line) => (
              <li key={line.id}>
                {line.id === view.removed && <strong>{t("confirm.removed")} · </strong>}
                {lineSummary(line)}
              </li>
            ))}
          </ul>
          {addition && (
            <p>
              <strong>{t("confirm.added")}</strong> · {lineSummary(addition)}
              {item && (
                <>
                  <br />
                  <bdi>{item.product}</bdi> · <bdi>{item.variant}</bdi> · <bdi>{item.list}</bdi>
                </>
              )}
            </p>
          )}
          {(doc.discountBps > 0 || doc.discountMinor) && (
            <p>
              {t("quotes.discount.label")}{" "}
              {doc.discountMinor
                ? `${formatMinor(doc.discountMinor, locale)} ${doc.tax?.currency}`
                : percent.format(doc.discountBps / 10000)}
            </p>
          )}
          {doc.totals?.roundingMinor && (
            <p>
              {t("quotes.rounding")} {formatMinor(-doc.totals.roundingMinor, locale)}{" "}
              {doc.tax?.currency}
              {proposed?.roundingRemoved && ` · ${t("confirm.removed")}`}
            </p>
          )}
          {doc.totals && (
            <p>
              <strong>
                {proposed ? t("confirm.before") : t("quotes.total")}{" "}
                {formatMinor(doc.totals.payableMinor, locale)} {doc.tax?.currency}
                {doc.tax?.mode === "included_only" && ` · ${t("catalog.tax.included")}`}
              </strong>
            </p>
          )}
          {proposed?.totals && (
            <p>
              <strong>
                {t("confirm.after")} · {formatMinor(proposed.totals.payableMinor, locale)}{" "}
                {proposed.tax?.currency}
                {proposed.tax?.mode === "included_only" && ` · ${t("catalog.tax.included")}`}
              </strong>
            </p>
          )}
        </>
      )}
      {view.dealTitle && <p>{t("confirm.stage", { deal: view.dealTitle })}</p>}
      {view.destination && <p>{t("confirm.status", { name: statusName(t, view.destination) })}</p>}
      {view.member && (
        <>
          <p>
            <strong>
              <bdi>{view.member}</bdi>
            </strong>
          </p>
          <p>
            {t("confirm.before")}: <bdi>{assignments(view.before)}</bdi>
          </p>
          <p>
            {t("confirm.after")}:{" "}
            <strong>
              <bdi>{assignments(view.after)}</bdi>
            </strong>
          </p>
        </>
      )}
      {view.pluginWrite && (
        <section style={{ overflowWrap: "anywhere" }}>
          <p>
            {view.pluginWrite.plugin_id} · {view.pluginWrite.action}
          </p>
          <p>
            {t("settings.plugins.write.scope", {
              op: view.pluginWrite.op,
              resource: view.pluginWrite.resource,
              key: view.pluginWrite.record_key,
              risk: view.pluginWrite.risk,
            })}
          </p>
          <p>
            <bdi>{view.pluginWrite.contactName}</bdi> {view.target}
          </p>
          <pre style={{ whiteSpace: "pre-wrap" }}>
            {JSON.stringify(
              { label: view.pluginWrite.label, value: view.pluginWrite.value },
              null,
              2,
            )}
          </pre>
        </section>
      )}
      {view.contacts.length > 0 && (
        <ol className="review-contacts">
          {view.contacts.map((c, index) => (
            <li key={c.id}>
              <div>
                {roles?.[index] && (
                  <strong className="review-contact-role">{t(roles[index])}</strong>
                )}
                {index === 1 && view.action === "core.contact.unmerged" ? (
                  <bdi>{c.name}</bdi>
                ) : (
                  <a href={`/contacts/${c.id}`}>
                    <bdi>{c.name}</bdi>
                  </a>
                )}
              </div>
              <span>{statusName(t, c.status)}</span>
            </li>
          ))}
        </ol>
      )}
      {view.handover && (
        <>
          <p>
            {t("confirm.before")} · <bdi>{view.handover.from}</bdi>
            <br />
            {t("confirm.after")} ·{" "}
            <strong>
              <bdi>{view.handover.to}</bdi>
            </strong>
          </p>
          <ul>
            {view.handover.stops.map((stop) => (
              <li key={stop}>
                {t(`contacts.give.stops.${stop}`, { person: view.handover?.to ?? "" })}
              </li>
            ))}
          </ul>
        </>
      )}
      {moved.length > 0 && (
        <p>
          <strong>
            {t(view.action === "core.contact.unmerged" ? "confirm.return" : "confirm.visible")}
          </strong>
          <br />
          {moved.map(([kind, n]) => t(`confirm.moved.${kind}` as MessageKey, { n })).join(" · ")}
        </p>
      )}
      {review.state === "approved" && <p>{t("confirm.approved")}</p>}
      <form action={decideAction} className="form form--inline">
        <input type="hidden" name="id" value={id} />
        {review.state === "pending" ? (
          <>
            <input type="hidden" name="nonce" value={review.nonce ?? ""} />
            <input type="hidden" name="digest" value={review.digest} />
            <button
              className="button button--primary"
              type="submit"
              name="decision"
              value="approved"
            >
              {t("confirm.approve")}
            </button>
            <button className="button" type="submit" name="decision" value="denied">
              {t("confirm.deny")}
            </button>
          </>
        ) : (
          <button className="button button--primary" type="submit" name="decision" value="retry">
            {t("confirm.retry")}
          </button>
        )}
      </form>
    </Room>
  );
}
