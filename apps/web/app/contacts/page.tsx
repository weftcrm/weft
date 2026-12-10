// SPDX-License-Identifier: AGPL-3.0-only
// The contacts section. Empty until contacts arrive (S14).
import type { Metadata } from "next";
import { requestTranslator } from "../../i18n/request";
import { Blocks } from "../../ui/blocks";
import { Room } from "../../ui/room";

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("contacts.title")} · Weft` };
}

export default async function ContactsPage() {
  const t = await requestTranslator();
  return (
    <Room title={t("contacts.title")} intro={t("contacts.intro")}>
      <Blocks
        t={t}
        blocks={[{ component: "list", label: "contacts.list", items: [], empty: "contacts.empty" }]}
      />
    </Room>
  );
}
