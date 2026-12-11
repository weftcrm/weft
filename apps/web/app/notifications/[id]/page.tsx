// SPDX-License-Identifier: AGPL-3.0-only
// Opens one notification (slice S24): the link of the email and of the bell.
// It marks the notification read and goes to the contact of its record, when
// the person may read that record now. Anything else (gone, hidden, another
// person's, not an id) shows the same page: it is no longer available.
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { contactPath } from "../../../lib/contacts";
import { NOTIFICATIONS_PATH } from "../../../lib/notifications";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { openNotificationFor } from "../read";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("notifications.title")} · Weft` };
}

export default async function OpenNotificationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const t = translator(await requestLocale());
  const { id } = await params;
  const person = await viewer();
  const contact = person === undefined ? null : await openNotificationFor(person, id);
  if (contact !== null) redirect(contactPath(contact));
  return (
    <Room title={t("notifications.title")} intro={t("notifications.gone")}>
      <a href={NOTIFICATIONS_PATH}>{t("notifications.back")}</a>
    </Room>
  );
}
