// SPDX-License-Identifier: AGPL-3.0-only
// Sign in with email and password. There is no sign-up: people get an account
// from the owner (S11), and the first owner from the install code (/setup).
import type { Metadata } from "next";
import Link from "next/link";
import { requestLocale } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { FORGOT_PASSWORD_PATH } from "../../lib/access";
import { connectionId } from "../../lib/destination";
import { errorKey, SIGN_IN_ERRORS } from "../../lib/forms";
import { FormError, Input } from "../../ui/input";
import { Room } from "../../ui/room";
import { signIn } from "./actions";
import { LinkAgain } from "./link-again";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("signIn.title")} · Weft` };
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = translator(await requestLocale());
  const params = await searchParams;
  const rid = connectionId(params.connect);
  const error = errorKey(SIGN_IN_ERRORS, params.error);
  return (
    <Room variant="entry" title={t("signIn.title")} intro={t(rid ? "assist.next" : "signIn.intro")}>
      {params.reset === "done" && error === undefined ? (
        <p className="room__text" role="status">
          {t("signIn.resetDone")}
        </p>
      ) : null}
      {params.password === "changed" && error === undefined ? (
        <p className="room__text" role="status">
          {t("signIn.passwordChanged")}
        </p>
      ) : null}
      <LinkAgain text={t("signIn.linkAgain")} />
      <form className="form" action={signIn}>
        {rid && <input type="hidden" name="connect" value={rid} />}
        <FormError text={error === undefined ? undefined : t(`signIn.error.${error}`)} />
        <Input name="email" label={t("signIn.email")} type="email" autoComplete="username" />
        <Input
          name="password"
          label={t("signIn.password")}
          type="password"
          autoComplete="current-password"
        />
        <button type="submit" className="button button--primary">
          {t("signIn.submit")}
        </button>
      </form>
      <p className="room__text">
        <Link href={FORGOT_PASSWORD_PATH}>{t("signIn.forgot")}</Link>
      </p>
    </Room>
  );
}
