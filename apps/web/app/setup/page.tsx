// SPDX-License-Identifier: AGPL-3.0-only
// The setup page: the holder of the install code creates the company's first
// owner. It exists only until that happens; then, and whenever the company or
// the database is not configured, it answers 404.

import { isCompanySetUp } from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale } from "../../i18n/request";
import { translator } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { runtimePool } from "../../lib/database";
import { errorKey, SETUP_ERRORS } from "../../lib/forms";
import { PASSWORD_LENGTH } from "../../lib/password";
import { Icon } from "../../ui/icon";
import { FormError, Input } from "../../ui/input";
import { Room } from "../../ui/room";
import { setUpOwner } from "./actions";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("setup.title")} · Weft` };
}

/** Whether the setup page exists: a configured company that has no owner yet. */
async function setupOpen(): Promise<boolean> {
  const pool = runtimePool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return false;
  return !(await isCompanySetUp(pool, companyId));
}

export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  if (!(await setupOpen())) notFound();
  const t = translator(await requestLocale());
  const error = errorKey(SETUP_ERRORS, (await searchParams).error);
  return (
    <Room variant="entry" title={t("setup.title")} intro={t("setup.intro")}>
      <form className="form" action={setUpOwner}>
        <FormError
          text={error === undefined ? undefined : t(`setup.error.${error}`, PASSWORD_LENGTH)}
        />
        <Input name="code" label={t("setup.code")} hint={t("setup.code.hint")} autoComplete="off" />
        <Input name="name" label={t("setup.name")} autoComplete="name" />
        <Input name="email" label={t("setup.email")} type="email" autoComplete="email" />
        <Input
          name="password"
          label={t("setup.password")}
          hint={t("setup.password.hint", PASSWORD_LENGTH)}
          type="password"
          autoComplete="new-password"
        />
        <Input
          name="confirm"
          label={t("setup.confirm")}
          type="password"
          autoComplete="new-password"
        />
        <button type="submit" className="button button--primary">
          {t("setup.submit")}
          <Icon name="arrow-right" />
        </button>
      </form>
    </Room>
  );
}
