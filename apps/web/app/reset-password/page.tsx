// SPDX-License-Identifier: AGPL-3.0-only
// The page a reset link opens (S08): the person chooses a new password. The
// token is in the fragment of the address, read by the form in the browser
// (form.tsx). The server renders the same page for every visitor and never sees
// the token in an address; the page sends no Referer (next.config.ts).
import type { Metadata } from "next";
import { requestLocale } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { FORGOT_PASSWORD_PATH } from "../../lib/access";
import { PASSWORD_LENGTH } from "../../lib/password";
import { Room } from "../../ui/room";
import { ResetPasswordForm } from "./form";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("resetPassword.title")} · Weft`, referrer: "no-referrer" };
}

export default async function ResetPasswordPage() {
  const t = translator(await requestLocale());
  return (
    <Room variant="entry" title={t("resetPassword.title")} intro={t("resetPassword.intro")}>
      <div className="entry__reset">
        <ResetPasswordForm
          forgotPath={FORGOT_PASSWORD_PATH}
          texts={{
            password: t("resetPassword.password"),
            passwordHint: t("resetPassword.password.hint", PASSWORD_LENGTH),
            confirm: t("resetPassword.confirm"),
            submit: t("resetPassword.submit"),
            missing: t("resetPassword.missing"),
            again: t("resetPassword.again"),
            errors: {
              link: t("resetPassword.error.link"),
              password: t("resetPassword.error.password", PASSWORD_LENGTH),
              confirm: t("resetPassword.error.confirm"),
              unavailable: t("resetPassword.error.unavailable"),
            },
          }}
        />
      </div>
    </Room>
  );
}
