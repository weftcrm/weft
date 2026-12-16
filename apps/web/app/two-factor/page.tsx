// SPDX-License-Identifier: AGPL-3.0-only
// The second-factor page (S07), and the only page a restricted session may
// open.
//
// - A person who has not enrolled sets up the code of an authenticator app: the
//   page offers a key (and its otpauth:// link) and asks for the code the app
//   then shows. The offer is not stored until that code confirms it; opening the
//   page again offers another key (after a mistyped code, the same one). The 10
//   recovery codes are made only when the code confirms the enrolment, and the
//   answer to that form is the one page that shows them (lib/second-factor.ts):
//   this page never holds a recovery code.
// - A person who has enrolled and signed in with the password types the code of
//   the app, or a recovery code when the phone is not at hand or the code of the
//   app is locked.
//
// - A person whose roles do not require the second factor and who has not
//   enrolled one has a full session already (S11): the page offers enrolment
//   by choice, with a way back.
//
// Every form is a plain POST (lib/second-factor.ts). A full session of a person
// who has enrolled has nothing to do here and goes home. The page is never
// cached: it holds the key.

import type { EnrolmentOffer, TwoFactorState } from "@weft/core";
import type { Metadata } from "next";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { requestLocale } from "../../i18n/request";
import { type Translate, translator } from "../../i18n/translate";
import { SECOND_FACTOR_FORMS, SIGN_IN_PATH, SIGN_OUT_PATH, visitorOf } from "../../lib/access";
import { enrolmentOfferFor, secondFactorState } from "../../lib/auth";
import {
  afterSignIn,
  connectionId,
  connectionPath,
  DESTINATION_COOKIE,
} from "../../lib/destination";
import { errorKey } from "../../lib/forms";
import { ENROLMENT_COOKIE, SECOND_FACTOR_ERRORS } from "../../lib/second-factor";
import { readSession } from "../../lib/visitor";
import { FormError, Input } from "../../ui/input";
import { Room } from "../../ui/room";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("twoFactor.title")} · Weft` };
}

type Session = NonNullable<Awaited<ReturnType<typeof readSession>>>;

/** The offer the page shows: the one of the ticket kept after a mistyped code, else a new one. */
async function offerFor(session: Session): Promise<EnrolmentOffer> {
  const kept = (await cookies()).get(ENROLMENT_COOKIE)?.value;
  return enrolmentOfferFor(session, kept === "" ? undefined : kept);
}

function SignOut({ t }: { t: Translate }) {
  return (
    <form className="form" method="post" action={SIGN_OUT_PATH}>
      <button type="submit" className="button">
        {t("twoFactor.signOut")}
      </button>
    </form>
  );
}

function Enrolment({
  offer,
  t,
  error,
  rid,
}: {
  rid: string | undefined;
  offer: EnrolmentOffer;
  t: Translate;
  error: string | undefined;
}) {
  return (
    <>
      <div className="steps">
        <section className="room__section" aria-labelledby="enrol-app">
          <h2 className="room__heading" id="enrol-app">
            {t("twoFactor.enrol.appHeading")}
          </h2>
          <p className="room__text">{t("twoFactor.enrol.appText")}</p>
          <p className="room__text">{t("twoFactor.enrol.keyLabel")}</p>
          <p className="secret" data-secret="key">
            {offer.key}
          </p>
          <p className="room__text">
            <a href={offer.uri}>{t("twoFactor.enrol.link")}</a>
          </p>
        </section>
        <section className="room__section" aria-labelledby="enrol-confirm">
          <h2 className="room__heading" id="enrol-confirm">
            {t("twoFactor.enrol.confirmHeading")}
          </h2>
          <form className="form" method="post" action={SECOND_FACTOR_FORMS.enrol}>
            {rid && <input type="hidden" name="connect" value={rid} />}
            <FormError text={error} />
            <input type="hidden" name="ticket" value={offer.ticket} />
            <Input
              name="code"
              label={t("twoFactor.enrol.code")}
              autoComplete="one-time-code"
              inputMode="numeric"
            />
            <button type="submit" className="button button--primary">
              {t("twoFactor.enrol.submit")}
            </button>
          </form>
          <p className="room__text">{t("twoFactor.enrol.codesLater")}</p>
        </section>
      </div>
      <SignOut t={t} />
    </>
  );
}

function Verification({
  state,
  t,
  error,
  rid,
}: {
  rid: string | undefined;
  state: TwoFactorState;
  t: Translate;
  error: string | undefined;
}) {
  return (
    <>
      <div className="steps">
        <section className="room__section" aria-labelledby="verify-app">
          <h2 className="room__heading" id="verify-app">
            {t("twoFactor.verify.heading")}
          </h2>
          {state.locked ? (
            <p className="form__error" role="alert">
              {t("twoFactor.verify.locked")}
            </p>
          ) : (
            <form className="form" method="post" action={SECOND_FACTOR_FORMS.verify}>
              {rid && <input type="hidden" name="connect" value={rid} />}
              <FormError text={error} />
              <Input
                name="code"
                label={t("twoFactor.verify.code")}
                autoComplete="one-time-code"
                inputMode="numeric"
              />
              <button type="submit" className="button button--primary">
                {t("twoFactor.verify.submit")}
              </button>
            </form>
          )}
        </section>
        <section className="room__section" aria-labelledby="verify-recovery">
          <h2 className="room__heading" id="verify-recovery">
            {t("twoFactor.recover.heading")}
          </h2>
          <p className="room__text">
            {t("twoFactor.recover.text", { count: String(state.recoveryCodesLeft) })}
          </p>
          <form className="form" method="post" action={SECOND_FACTOR_FORMS.recover}>
            {rid && <input type="hidden" name="connect" value={rid} />}
            {state.locked ? <FormError text={error} /> : null}
            <Input name="code" label={t("twoFactor.recover.code")} autoComplete="off" />
            <button type="submit" className="button">
              {t("twoFactor.recover.submit")}
            </button>
          </form>
        </section>
      </div>
      <SignOut t={t} />
    </>
  );
}

export default async function TwoFactorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await readSession(await headers());
  if (session === null) redirect(SIGN_IN_PATH);
  const enrolled = session.user.twoFactorEnabled === true;
  // A full session of a person who has not enrolled needs no second factor
  // (S11): the page offers enrolment by choice. Any other full session is done.
  const optional = visitorOf(session) === "full";
  // The page of the notification the person opened signed out, or home (S24).
  const rid = connectionId((await searchParams).connect);
  const next = rid
    ? connectionPath(rid)
    : afterSignIn((await cookies()).get(DESTINATION_COOKIE)?.value);
  if (optional && enrolled) redirect(next);
  const t = translator(await requestLocale());
  const code = errorKey(SECOND_FACTOR_ERRORS, (await searchParams).error);
  const error = code === undefined ? undefined : t(`twoFactor.error.${code}`);
  const { name, email } = session.user;
  const intro = enrolled
    ? t("twoFactor.verify.intro")
    : optional
      ? t("twoFactor.optional.intro")
      : t("twoFactor.intro");
  return (
    <Room variant="entry" title={t("twoFactor.title")} intro={intro}>
      {rid && <p className="room__text">{t("assist.next")}</p>}
      <p className="room__text">{t("twoFactor.signedInAs", { name, email })}</p>
      {optional ? (
        <p className="room__text">
          <a href={next}>{t("twoFactor.optional.skip")}</a>
        </p>
      ) : null}
      {enrolled ? (
        <Verification
          state={await secondFactorState(session.user.id)}
          t={t}
          error={error}
          rid={rid}
        />
      ) : (
        <Enrolment offer={await offerFor(session)} t={t} error={error} rid={rid} />
      )}
    </Room>
  );
}
