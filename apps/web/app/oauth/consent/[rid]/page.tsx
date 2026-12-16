// SPDX-License-Identifier: AGPL-3.0-only
import { reviewConsent } from "@weft/core/assistants";
import { requestTranslator } from "../../../../i18n/request";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { FormError, Input } from "../../../../ui/input";
import { Room } from "../../../../ui/room";
import { viewer } from "../../../contacts/read";

export const dynamic = "force-dynamic";

export default async function ConsentPage({
  params,
  searchParams,
}: {
  params: Promise<{ rid: string }>;
  searchParams: Promise<{ error?: string; level?: string }>;
}) {
  const t = await requestTranslator();
  const { rid } = await params;
  const { error, level: retry } = await searchParams;
  const actor = await viewer(),
    pool = businessPool(),
    company = instanceCompanyId();
  const review = actor && pool && company ? await reviewConsent(pool, company, actor, rid) : null;
  if (!review)
    return (
      <Room
        variant="entry"
        title={t("assist.title")}
        intro={t(error === "not_enrollable" ? "assist.ineligible" : "assist.invalid")}
      >
        <a href="/">{t("assist.back")}</a>
      </Room>
    );
  return (
    <Room variant="entry" title={t("assist.title")} intro={t("assist.verify")}>
      <form className="form assistant-consent" method="post" action="/oauth/consent">
        <input type="hidden" name="rid" value={rid} />
        <input type="hidden" name="nonce" value={review.nonce} />
        <div className="assistant-app">
          <span className="field__label">{t("assist.origin")}</span>
          <strong dir="ltr">{review.origin}</strong>
          <span className="field__label">{t("assist.app")}</span>
          <bdi>{review.name}</bdi>
        </div>
        {review.eligible ? (
          <>
            <fieldset className="choices">
              <legend className="field__label">{t("assist.access")}</legend>
              {(["write", "read"] as const).map((level) =>
                level === "write" && review.level === "read" ? null : (
                  <label key={level} className="choices__option">
                    <input
                      type="radio"
                      name="level"
                      value={level}
                      defaultChecked={level === (retry === "read" ? "read" : review.level)}
                    />
                    <span>
                      <strong>{t(`assist.${level}`)}</strong>
                      <span className="assistant-detail">{t(`assist.${level}Detail`)}</span>
                    </span>
                  </label>
                ),
              )}
            </fieldset>
            <p className="room__text">{t("assist.duration")}</p>
            <FormError text={error === "wrong_code" ? t("assist.wrong") : undefined} />
            <Input
              name="totp"
              label={t("assist.code")}
              hint={t("assist.fresh")}
              autoComplete="one-time-code"
              inputMode="numeric"
              maxLength={10}
            />
          </>
        ) : (
          <p className="room__text">{t("assist.ineligible")}</p>
        )}
        <div className="assistant-actions">
          {review.eligible && (
            <button
              type="submit"
              className="button button--primary"
              name="decision"
              value="approve"
            >
              {t("assist.allow")}
            </button>
          )}
          <button type="submit" className="button" name="decision" value="deny" formNoValidate>
            {t("assist.deny")}
          </button>
        </div>
      </form>
    </Room>
  );
}
