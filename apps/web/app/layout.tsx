// SPDX-License-Identifier: AGPL-3.0-only
import "./tokens.css";
import "./tokens-system.css";
import "./fonts.css";
import "./globals.css";
import { DEFAULT_APPEARANCE } from "@weft/core";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { requestLocale } from "../i18n/request";
import { translator } from "../i18n/translate";
import { MODE_SCRIPT, rootAttributes } from "../lib/appearance";
import { RootAppearance } from "../ui/root-appearance";
import { AppShell } from "../ui/shell";
import { readRequestAppearance } from "./appearance/read";
import { readBell } from "./notifications/read";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: "Weft", description: t("app.description") };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const locale = await requestLocale();
  // The bell of the person's notifications (S24), or none.
  const [bell, appearance] = await Promise.all([readBell(), readRequestAppearance()]);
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
          follow={appearance !== DEFAULT_APPEARANCE}
        />
        <AppShell t={translator(locale)} locale={locale} bell={bell} appearance={appearance}>
          {children}
        </AppShell>
      </body>
    </html>
  );
}
