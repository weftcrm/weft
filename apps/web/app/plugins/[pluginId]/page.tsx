// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { readPluginMenuView } from "../../../lib/plugins-menu";
import { viewer } from "../../contacts/read";
import { PluginViewBlocks } from "../action-form";

export const dynamic = "force-dynamic";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ pluginId: string }>;
}): Promise<Metadata> {
  const locale = await requestLocale();
  const person = await viewer();
  if (!person) return { title: "Weft" };
  const { pluginId } = await params;
  const view = await readPluginMenuView(person, pluginId).catch(() => null);
  return { title: view ? `${view.content.title[locale]} · Weft` : "Weft" };
}

export default async function PluginMenuPage({
  params,
}: {
  params: Promise<{ pluginId: string }>;
}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const person = await viewer();
  if (!person) notFound();
  const { pluginId } = await params;
  const view = await readPluginMenuView(person, pluginId);
  if (!view) notFound();

  return (
    <main className="page">
      <header className="page__header">
        <div className="page__heading">
          <h1>
            <bdi>{view.content.title[locale]}</bdi>
          </h1>
          <p className="slot__empty">{t("contacts.slot.attribution", { plugin: view.pluginId })}</p>
        </div>
      </header>
      <section className="card">
        <div className="slot__blocks">
          <PluginViewBlocks
            pluginId={view.pluginId}
            slot="app.menu"
            content={view.content}
            locale={locale}
          />
        </div>
      </section>
    </main>
  );
}
