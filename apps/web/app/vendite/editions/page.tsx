// SPDX-License-Identifier: AGPL-3.0-only
import "./editions.css";
import { quoteWritesOpen, readPrintSettings } from "@weft/core";
import { notFound } from "next/navigation";
import { requestTranslator } from "../../../i18n/request";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { viewer } from "../../contacts/read";
import { editionProfile } from "../access";
import { decideEdition } from "./actions";
import { editionFor, languages } from "./review";

export async function generateMetadata() {
  const t = await requestTranslator();
  return { title: `${t("editions.title")} · Weft` };
}

export default async function EditionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const person = await viewer();
  const pool = businessPool();
  const company = instanceCompanyId();
  if (!person || !pool || !company) notFound();
  const profile = await editionProfile(person);
  if (profile === undefined) notFound();
  const t = await requestTranslator();
  const query = await searchParams;
  const back = (
    <a className="back" href="/vendite">
      <Icon name="arrow-left" size={15} />
      {t("catalog.back")}
    </a>
  );
  const title = t("editions.title");
  const intro = t("editions.intro");
  const [settings, writable] = await Promise.all([
    readPrintSettings(pool, company, person),
    profile !== null && quoteWritesOpen(pool, company, person),
  ]);
  if (!settings) notFound();
  // Do not display a previous approval alongside newly saved texts.
  const current = await editionProfile(person);
  if (current === undefined) notFound();
  if (current?.counter !== profile?.counter || current?.id !== profile?.id)
    return (
      <Room title={title} intro={intro} before={back}>
        <p className="form__notice">{t("editions.changed")}</p>
        <a href="/vendite/editions">{t("editions.reload")}</a>
      </Room>
    );

  const editions = languages.map((locale) => editionFor(profile, settings, locale));
  const selected = editions.find((e) => e.locale === query.review);
  const notice = query.notice;
  const updated = editions.find((e) => e.locale === query.updated);
  const status = (edition: ReturnType<typeof editionFor>) => {
    if (!profile) return t("editions.optional");
    if (edition.expected) return t("editions.approved");
    return t(edition.complete ? "editions.pending" : "editions.incomplete");
  };
  return (
    <Room title={title} intro={intro} before={back}>
      {profile ? (
        <p className="room__text">
          {t("editions.scope")} <code>{profile.kinds.join(", ")}</code>
        </p>
      ) : (
        <p className="form__notice">{t("editions.inactive")}</p>
      )}
      {profile && !writable ? <p className="form__notice">{t("quotes.readOnly")}</p> : null}
      {notice === "unknown" || notice === "changed" || notice === "off" ? (
        <p role="alert" className="form__error">
          {t(`editions.${notice}`)}
        </p>
      ) : null}
      {updated ? (
        <p role="status" className="form__notice">
          {t("editions.result", {
            language: t(`quotes.print.language.${updated.locale}`),
            status: status(updated),
          })}
        </p>
      ) : null}
      <div className="editions">
        {editions.map((edition) => {
          const { locale, expected, reviewed } = edition;
          const language = t(`quotes.print.language.${locale}`);
          return (
            <section className="room__section" key={locale} data-edition={locale}>
              <h2 className="room__heading">{language}</h2>
              <strong
                className={
                  expected ? "edition-approved" : profile ? "edition-pending" : "edition-optional"
                }
              >
                {status(edition)}
              </strong>
              <p className="room__text">
                {t("editions.terms")} <bdi>{reviewed.termsVersion || "—"}</bdi>
                <br />
                {t("editions.privacy")} <bdi>{reviewed.privacyVersion || "—"}</bdi>
              </p>
              <a
                className="button"
                aria-current={selected?.locale === locale ? "location" : undefined}
                href={`/vendite/editions?review=${locale}#review`}
              >
                {t("editions.review", { language })}
                <Icon name="arrow-right" size={15} />
              </a>
            </section>
          );
        })}
      </div>
      <p className="room__text">
        {t("editions.edit")} <a href="/vendite/print">{t("printSettings.nav")}</a>
      </p>
      {selected ? <Review key={selected.revision} edition={selected} writable={writable} /> : null}
    </Room>
  );
}

async function Review({
  edition,
  writable,
}: {
  edition: ReturnType<typeof editionFor>;
  writable: boolean;
}) {
  const t = await requestTranslator();
  const { locale, reviewed, expected, complete, revision } = edition;
  const language = t(`quotes.print.language.${locale}`);
  const operation = expected ? "revoke" : "approve";
  return (
    <section id="review" className="room__section edition-review" tabIndex={-1}>
      <h2 className="room__heading">{t("editions.saved", { language })}</h2>
      {expected ? (
        <p className="room__text">
          {t("editions.id")} <code>{expected}</code>
        </p>
      ) : null}
      {!complete && writable ? <p className="form__notice">{t("editions.missing")}</p> : null}
      {(["terms", "privacy"] as const).map((field) => (
        <div key={field}>
          <h3 className="room__heading">
            {t(`printSettings.${field}`)} · <bdi>{reviewed[`${field}Version`] || "—"}</bdi>
          </h3>
          <p className="edition-text" lang={locale}>
            {reviewed[field] || "—"}
          </p>
        </div>
      ))}
      {writable && (expected || complete) ? (
        <form action={decideEdition} className="form">
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="revision" value={revision} />
          <input type="hidden" name="operation" value={operation} />
          <p className={expected ? "form__error" : "form__notice"}>
            {t(expected ? "editions.revokeEffect" : "editions.approveEffect")}
          </p>
          {expected ? <p className="room__text">{t("editions.originals")}</p> : null}
          <label>
            <input type="checkbox" name="confirm" required value="yes" />{" "}
            {t("editions.confirm", { language })}
          </label>
          <div className="edition-actions">
            <a className="button" href="/vendite/editions">
              {t("editions.cancel")}
            </a>
            <Submit primary={!expected} label={t(`editions.${operation}`, { language })} />
          </div>
        </form>
      ) : null}
    </section>
  );
}
