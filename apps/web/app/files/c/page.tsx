// SPDX-License-Identifier: AGPL-3.0-only
// The page a download link opens (slice S23). It does not say whether the file
// exists: the download route answers that, and a missing file, a revoked link
// and a file out of reach all answer the same. The token stays in the fragment.
import type { Metadata } from "next";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { Room } from "../../../ui/room";
import { DownloadForm } from "./form";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return {
    title: `${t("contacts.files.download.title")} · Weft`,
    referrer: "no-referrer",
  };
}

function one(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

export default async function FileDownloadPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = translator(await requestLocale());
  const query = (await searchParams) ?? {};
  return (
    <Room
      variant="entry"
      title={t("contacts.files.download.title")}
      intro={t("contacts.files.download.intro")}
    >
      <DownloadForm
        contact={one(query.contact)}
        file={one(query.file)}
        label={t("contacts.files.download.submit")}
      />
    </Room>
  );
}
