// SPDX-License-Identifier: AGPL-3.0-only
// "Forgot your password?": the person types their address and gets a link by
// email, valid for a short time and once (S08). The page answers the same for
// every address.

import { RESET_LINK_VALID_MINUTES } from "@weft/core";
import type { Metadata } from "next";
import Link from "next/link";
import { requestLocale } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { SIGN_IN_PATH } from "../../lib/access";
import { errorKey, FORGOT_PASSWORD_ERRORS } from "../../lib/forms";
import { Icon } from "../../ui/icon";
import { FormError, Input } from "../../ui/input";
import { Room } from "../../ui/room";
import { requestReset } from "./actions";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("forgotPassword.title")} · Weft` };
}

export default async function ForgotPasswordPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = translator(await requestLocale());
  const params = await searchParams;
  const error = errorKey(FORGOT_PASSWORD_ERRORS, params.error);
  if (params.sent === "1") {
    return (
      <Room variant="entry" title={t("forgotPassword.title")} intro={t("forgotPassword.intro")}>
        <p className="room__text" role="status">
          {t("forgotPassword.sent", { minutes: RESET_LINK_VALID_MINUTES })}
        </p>
        <p className="room__text">
          <Link href={SIGN_IN_PATH}>{t("forgotPassword.back")}</Link>
        </p>
      </Room>
    );
  }
  return (
    <Room variant="entry" title={t("forgotPassword.title")} intro={t("forgotPassword.intro")}>
      <form className="form" action={requestReset}>
        <FormError text={error === undefined ? undefined : t(`forgotPassword.error.${error}`)} />
        <Input
          name="email"
          label={t("forgotPassword.email")}
          type="email"
          autoComplete="username"
        />
        <button type="submit" className="button button--primary">
          {t("forgotPassword.submit")}
          <Icon name="arrow-right" />
        </button>
      </form>
      <p className="room__text">
        <Link href={SIGN_IN_PATH}>{t("forgotPassword.back")}</Link>
      </p>
    </Room>
  );
}
