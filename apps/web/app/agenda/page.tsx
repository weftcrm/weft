// SPDX-License-Identifier: AGPL-3.0-only
// The agenda section. Empty until activities and tasks arrive (S18).
import type { Metadata } from "next";
import { requestTranslator } from "../../i18n/request";
import { Blocks } from "../../ui/blocks";
import { Room } from "../../ui/room";

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("agenda.title")} · Weft` };
}

export default async function AgendaPage() {
  const t = await requestTranslator();
  return (
    <Room title={t("agenda.title")} intro={t("agenda.intro")}>
      <Blocks
        t={t}
        blocks={[{ component: "list", label: "agenda.list", items: [], empty: "agenda.empty" }]}
      />
    </Room>
  );
}
