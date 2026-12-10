// SPDX-License-Identifier: AGPL-3.0-only
import Link from "next/link";
import type { ReactNode } from "react";
import type { MessageKey, Translate } from "../i18n/translate";
import { NavLink } from "./nav-link";

/** The sections of the main menu, in menu order. */
export const SECTIONS = [
  { href: "/contacts", label: "nav.contacts" },
  { href: "/agenda", label: "nav.agenda" },
  { href: "/settings", label: "nav.settings" },
] as const satisfies readonly { href: string; label: MessageKey }[];

/** The frame around every page: the brand, the main menu, and the page itself. */
export function AppShell({ t, children }: { t: Translate; children: ReactNode }) {
  return (
    <div className="shell">
      <a className="shell__skip" href="#content">
        {t("shell.skipToContent")}
      </a>
      <header className="shell__header">
        <Link className="shell__brand" href="/">
          Weft
        </Link>
        <nav className="shell__nav" aria-label={t("shell.navigation")}>
          <ul className="shell__menu">
            {SECTIONS.map((section) => (
              <li key={section.href}>
                <NavLink href={section.href}>{t(section.label)}</NavLink>
              </li>
            ))}
          </ul>
        </nav>
      </header>
      <div className="shell__content" id="content" tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
