// SPDX-License-Identifier: AGPL-3.0-only
import "./tokens.css";
import "./tokens-system.css";
import "./fonts.css";
import "./globals.css";
import "./loom.css";
import "./workspace.css";
import "./record.css";
import "./contacts.css";
import "./theme.css";
import "./administration.css";
import "./catalog.css";
import "./deals.css";
import "./conversations.css";
import { randomUUID } from "node:crypto";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { requestLocale } from "../i18n/request";
import { translator } from "../i18n/translate";
import { MODE_SCRIPT, rootAttributes } from "../lib/appearance";
import { pluginMenuShell } from "../lib/plugins-menu";
import { recordCatalogVisible } from "../lib/records-nav";
import { venditeShell } from "../lib/vendite";
import { RootAppearance } from "../ui/root-appearance";
import { AppShell } from "../ui/shell";
import { readAppearanceState, readRequestAppearance } from "./appearance/read";
import { readBell } from "./notifications/read";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: "Weft", description: t("app.description") };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const locale = await requestLocale();
  // The bell of the person's notifications (S24), or none.
  const [bell, read, appearance, venditeExtra, pluginExtra, records] = await Promise.all([
    readBell(),
    readAppearanceState(),
    readRequestAppearance(),
    venditeShell(),
    pluginMenuShell(locale),
    recordCatalogVisible(),
  ]);
  const extra = [...venditeExtra, ...pluginExtra];
  // The person's mode and the company theme (S24b) are on the root before the
  // first paint: the server writes them, and MODE_SCRIPT resolves "system" in
  // the head. The script may change data-mode before React hydrates.
  return (
    <html lang={locale} {...rootAttributes(appearance)} suppressHydrationWarning>
      <head>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: a fixed script of Weft's own, no data in it */}
        <script dangerouslySetInnerHTML={{ __html: MODE_SCRIPT }} />
      </head>
      <body>
        <RootAppearance
          attributes={rootAttributes(appearance)}
          state={read.state}
          rendering={randomUUID()}
        />
        <AppShell
          t={translator(locale)}
          locale={locale}
          bell={bell}
          appearance={appearance}
          signedIn={read.state === "person" || bell !== undefined}
          extra={extra}
          records={records}
        >
          {children}
        </AppShell>
      </body>
    </html>
  );
}
