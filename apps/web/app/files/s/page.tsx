// SPDX-License-Identifier: AGPL-3.0-only
// The page a supplier link opens (slice S103). It does not say whether the
// file exists: preview answers that, and a missing, expired or revoked code
// all answer the same. The token stays in the fragment. The page is not
// indexed.
import type { Metadata } from "next";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { Room } from "../../../ui/room";
import { ShareForm } from "./form";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return {
    title: `${t("quotes.share.public.title")} · Weft`,
    referrer: "no-referrer",
    robots: { index: false, follow: false, nocache: true },
  };
}

function one(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

export default async function ShareDownloadPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const query = (await searchParams) ?? {};
  return (
    <Room
      variant="entry"
      title={t("quotes.share.public.title")}
      intro={t("quotes.share.public.intro")}
    >
      <ShareForm
        file={one(query.file)}
        locale={locale}
        unavailable={t("quotes.share.public.unavailable")}
        outdated={t("quotes.share.public.outdated")}
        download={t("quotes.share.public.download")}
        company={t("quotes.share.public.company")}
        fileName={t("quotes.share.public.file")}
        expires={t("quotes.share.public.expires")}
      />
    </Room>
  );
}
