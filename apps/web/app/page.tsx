// SPDX-License-Identifier: AGPL-3.0-only
import { requestTranslator } from "../i18n/request";
import { Room } from "../ui/room";

export default async function HomePage() {
  const t = await requestTranslator();
  return <Room title={t("home.title")} intro={t("home.intro")} />;
}
