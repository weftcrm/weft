// SPDX-License-Identifier: AGPL-3.0-only
// What a visitor sent from the website, as plain text. The times inside it are the ones that
// the website said; the time of the entry is when Weft received it. Each text of the visitor is
// in its own <bdi>, so one that runs from right to left does not move the words around it.
import type { SiteRequestDetails } from "@weft/core";
import type { Translate } from "../../../i18n/translate";

export function SiteRequestBody({
  t,
  details,
  when,
}: {
  t: Translate;
  details: SiteRequestDetails;
  when: (time: string) => string;
}) {
  const { marketing, click } = details;
  const list = (rows: readonly (readonly [string, string | undefined])[]) => (
    <dl className="site-request__list">
      {rows.map(([label, value], index) =>
        value ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: two answers can have the same label.
          <div key={index}>
            <dt>
              <bdi>{label}</bdi>
            </dt>
            <dd>
              <bdi>{value}</bdi>
            </dd>
          </div>
        ) : null,
      )}
    </dl>
  );
  return (
    <div className="site-request">
      {details.message ? (
        <p>
          <bdi>{details.message}</bdi>
        </p>
      ) : null}
      {list([
        ...(details.answers ?? []).map(({ label, text }) => [label, text] as const),
        [t("contacts.field.name"), details.name],
        [t("contacts.field.phone"), details.phone],
        [t("contacts.field.email"), details.email],
        [t("contacts.website.form"), details.form],
      ])}
      {marketing ? (
        <details>
          <summary>{t("contacts.website.marketing", { time: when(marketing.at) })}</summary>
          <p>
            <bdi>{marketing.text}</bdi>
          </p>
          {list([[t("contacts.website.version"), marketing.version]])}
        </details>
      ) : null}
      {click && Object.keys(click).length > 0 ? (
        <details>
          <summary>{t("contacts.website.click")}</summary>
          {list(
            Object.entries(click).map(([name, value]) =>
              name === "at"
                ? [t("contacts.website.click.at"), when(value)]
                : name === "landing"
                  ? [t("contacts.website.click.landing"), value]
                  : [name, value],
            ),
          )}
        </details>
      ) : null}
    </div>
  );
}
