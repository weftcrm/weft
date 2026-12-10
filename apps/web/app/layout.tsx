// SPDX-License-Identifier: AGPL-3.0-only
import "./globals.css";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { requestLocale } from "../i18n/request";
import { translator } from "../i18n/translate";
import { AppShell } from "../ui/shell";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: "Weft", description: t("app.description") };
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const locale = await requestLocale();
  return (
    <html lang={locale}>
      <body>
        <AppShell t={translator(locale)}>{children}</AppShell>
      </body>
    </html>
  );
}
