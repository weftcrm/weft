// SPDX-License-Identifier: AGPL-3.0-only

import { ACTIVE_CUSTOMERS, AFTER_SALES, readCallsToday } from "@weft/core";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { requestLocale } from "../../../i18n/request";
import { translator } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { readPluginMenuView } from "../../../lib/plugins-menu";
import { viewer } from "../../contacts/read";
import { PluginViewBlocks } from "../action-form";
import { Queue } from "../after-sales";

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
  searchParams,
}: {
  searchParams: Promise<{
    failed?: string;
    closed?: string;
    q?: string;
    pick?: string;
    focus?: string;
    page?: string | string[];
  }>;
  params: Promise<{ pluginId: string }>;
}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const person = await viewer();
  if (!person) notFound();
  const { pluginId } = await params;
  const view = await readPluginMenuView(person, pluginId);
  if (!view) notFound();
  const active = pluginId === ACTIVE_CUSTOMERS && view.publisher === "weft";
  const pool = businessPool();
  const company = instanceCompanyId();
  if (active && (!pool || !company)) notFound();
  const rawPage = active || pluginId === AFTER_SALES ? (await searchParams).page : undefined;
  if (rawPage !== undefined && (typeof rawPage !== "string" || !/^[1-9]\d{0,6}$/.test(rawPage)))
    notFound();
  const page = Number(rawPage ?? 1);
  const calls =
    active && pool && company ? await readCallsToday(pool, company, person, page) : null;
  const messages = view.content.messages[locale];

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
          {pluginId === AFTER_SALES && view.publisher === "weft" ? (
            <Queue messages={messages} locale={locale} page={page} query={await searchParams} />
          ) : calls ? (
            calls.rows.length ? (
              <ol className="room__list">
                {calls.rows.map((call) => (
                  <li key={call.id}>
                    <strong>
                      <bdi>{call.name}</bdi>
                    </strong>
                    <p>{messages[call.reason]}</p>
                    <a className="button" href={`/contacts/${call.id}?callback=1#register-call`}>
                      {messages.action} <bdi>{call.name}</bdi>
                    </a>
                  </li>
                ))}
              </ol>
            ) : (
              <p>{messages.empty}</p>
            )
          ) : (
            <PluginViewBlocks
              pluginId={view.pluginId}
              slot="app.menu"
              content={view.content}
              locale={locale}
            />
          )}
          {calls && page > 1 ? <a href={`?page=${page - 1}`}>{messages.previous}</a> : null}
          {calls?.hasNext ? <a href={`?page=${page + 1}`}>{messages.next}</a> : null}
        </div>
      </section>
    </main>
  );
}
