// SPDX-License-Identifier: AGPL-3.0-only
// The page of one notification (slice S24): the link of the email. It shows
// the notification as the person reads it now, and changes nothing: opening
// it (marking it read and going to the contact of its task) is a POST of its
// "Open" button (openAction). Anything else (gone, hidden, no longer the
// person's task, another person's, not an id) shows the same page: it is no
// longer available. A person who opened the link signed out comes back here
// after signing in (lib/destination.ts).
import type { Metadata } from "next";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { NOTIFICATIONS_PATH } from "../../../lib/notifications";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { NotificationItem } from "../entry";
import { readNotificationFor } from "../read";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("notifications.title")} · Weft` };
}

export default async function NotificationPage({ params }: { params: Promise<{ id: string }> }) {
  const locale = await requestLocale();
  const t = translator(locale);
  const { id } = await params;
  const person = await viewer();
  const found = person === undefined ? null : await readNotificationFor(person, id);
  if (found === null) {
    return (
      <Room title={t("notifications.title")} intro={t("notifications.gone")}>
        <a href={NOTIFICATIONS_PATH}>{t("notifications.back")}</a>
      </Room>
    );
  }
  const when = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: found.timeZone,
  });
  return (
    <Room title={t("notifications.title")} intro={t("notifications.intro")}>
      <ul className="notifications">
        <NotificationItem entry={found.entry} t={t} when={when} markRead={false} />
      </ul>
      <a href={NOTIFICATIONS_PATH}>{t("notifications.back")}</a>
    </Room>
  );
}
