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
  const doc = view.document;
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
                {line.quantity} × {line.text}
                {line.money && (
                  <>
                    {" "}
                    · {formatMinor(BigInt(line.money.grossMinor), locale)} {doc.tax?.currency}
                  </>
                )}
              </li>
            ))}
          </ul>
          {doc.totals && (
            <p>
              <strong>
                {t("quotes.total")} {formatMinor(doc.totals.payableMinor, locale)}{" "}
                {doc.tax?.currency}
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
