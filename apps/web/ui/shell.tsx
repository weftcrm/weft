// SPDX-License-Identifier: AGPL-3.0-only
import Link from "next/link";
import type { ReactNode } from "react";
import type { MessageKey, Translate } from "../i18n/translate";
import { bellCount, NOTIFICATIONS_PATH } from "../lib/notifications";
import { NavLink } from "./nav-link";

/** The sections of the main menu, in menu order. */
export const SECTIONS = [
  { href: "/contacts", label: "nav.contacts" },
  { href: "/agenda", label: "nav.agenda" },
  { href: "/settings", label: "nav.settings" },
] as const satisfies readonly { href: string; label: MessageKey }[];

/**
 * The frame around every page: the brand, the main menu, and the page itself.
 * `bell` is the unread count of the person's notifications (S24); without it
 * (no full session, or notifications unavailable) the header shows no bell.
 */
export function AppShell({
  t,
  bell,
  children,
}: {
  t: Translate;
  bell?: number | undefined;
  children: ReactNode;
}) {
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
            {bell === undefined ? null : (
              <li>
                <NavLink href={NOTIFICATIONS_PATH}>
                  <span className="shell__bell">
                    <span aria-hidden="true">{t("nav.notifications")}</span>
                    {bell > 0 ? (
                      <span className="shell__badge" aria-hidden="true">
                        {bellCount(bell)}
                      </span>
                    ) : null}
                    <span className="shell__hidden">
                      {bell > 0
                        ? t("shell.bell.unread", { count: bellCount(bell) })
                        : t("shell.bell.none")}
                    </span>
                  </span>
                </NavLink>
              </li>
            )}
          </ul>
        </nav>
      </header>
      <div className="shell__content" id="content" tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
