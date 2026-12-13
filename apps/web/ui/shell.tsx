// SPDX-License-Identifier: AGPL-3.0-only
import type { Appearance } from "@weft/core";
import Link from "next/link";
import type { ReactNode } from "react";
import type { MessageKey, Translate } from "../i18n/translate";
import { APPEARANCE_PATH, PREFERENCES_ANCHOR } from "../lib/appearance";
import { NEW_CONTACT_PATH } from "../lib/contacts";
import { bellCount, NOTIFICATIONS_PATH } from "../lib/notifications";
import { Logo } from "./logo";
import { NavLink } from "./nav-link";
import { type Command, Shortcuts, type ShortcutTexts } from "./shortcuts";

/** The sections of the main menu, in menu order, with their G sequence. */
export const SECTIONS = [
  { href: "/contacts", label: "nav.contacts", keys: ["G", "C"] },
  { href: "/agenda", label: "nav.agenda", keys: ["G", "A"] },
  { href: "/settings", label: "nav.settings", keys: ["G", ","] },
] as const satisfies readonly { href: string; label: MessageKey; keys: readonly string[] }[];

/** The commands of the command bar: the sections, then the actions. */
export type ShellSection = {
  href: string;
  label: MessageKey;
  keys: readonly string[];
};

function commands(
  t: Translate,
  appearance: Appearance | undefined,
  extra: readonly ShellSection[],
): Command[] {
  const go = t("shell.command.go");
  const act = t("shell.command.actions");
  const list: Command[] = [...SECTIONS, ...extra].map((section) => ({
    id: section.href.slice(1),
    label: t(section.label),
    group: go,
    href: section.href,
    keys: section.keys,
  }));
  list.push(
    {
      id: "notifications",
      label: t("nav.notifications"),
      group: go,
      href: NOTIFICATIONS_PATH,
      keys: ["G", "N"],
    },
    { id: "new-contact", label: t("contacts.add"), group: act, href: NEW_CONTACT_PATH },
    {
      id: "preferences",
      label: t("settings.preferences.heading"),
      group: act,
      href: `/settings#${PREFERENCES_ANCHOR}`,
    },
  );
  if (appearance?.canChangeTheme === true) {
    list.push({
      id: "appearance",
      label: t("appearance.title"),
      group: act,
      href: APPEARANCE_PATH,
    });
  }
  return list;
}

function shortcutTexts(t: Translate, extra: readonly ShellSection[]): ShortcutTexts {
  const list: { keys: readonly string[]; text: string }[] = [
    { keys: ["⌘", "K"], text: t("shell.shortcuts.command") },
    { keys: ["G", "C"], text: t("shell.shortcuts.contacts") },
    { keys: ["G", "A"], text: t("shell.shortcuts.agenda") },
  ];
  if (extra.some((section) => section.href === "/vendite")) {
    list.push({ keys: ["G", "V"], text: t("shell.shortcuts.vendite") });
  }
  list.push(
    { keys: ["G", ","], text: t("shell.shortcuts.settings") },
    { keys: ["G", "N"], text: t("shell.shortcuts.notifications") },
    { keys: ["/"], text: t("shell.shortcuts.search") },
    { keys: ["?"], text: t("shell.shortcuts.help") },
  );
  return {
    search: t("shell.search"),
    placeholder: t("shell.command.placeholder"),
    empty: t("shell.command.empty"),
    hint: t("shell.command.hint"),
    help: t("shell.shortcuts.heading"),
    close: t("shell.shortcuts.close"),
    list,
  };
}

/**
 * The frame around every page: the brand, the command bar, the main menu, and
 * the page itself. `bell` is the unread count of the person's notifications
 * (S24); without it (no full session, or notifications unavailable) the header
 * shows no bell. The keys of the menu are hints for sighted keyboard users,
 * beside each link and hidden from assistive technology: a link's text and
 * name are the entry's name alone.
 */
export function AppShell({
  t,
  bell,
  appearance,
  extra = [],
  children,
}: {
  t: Translate;
  locale?: string;
  bell?: number | undefined;
  appearance?: Appearance;
  extra?: readonly ShellSection[];
  children: ReactNode;
}) {
  return (
    <div className="shell">
      <a className="shell__skip" href="#content">
        {t("shell.skipToContent")}
      </a>
      <header className="shell__header">
        <Link className="shell__brand" href="/">
          <Logo className="logo" />
        </Link>
        <Shortcuts commands={commands(t, appearance, extra)} texts={shortcutTexts(t, extra)} />
        <nav className="shell__nav" aria-label={t("shell.navigation")}>
          <ul className="shell__menu">
            {[...SECTIONS, ...extra].map((section) => (
              <li key={section.href}>
                <NavLink href={section.href}>{t(section.label)}</NavLink>
                <span className="keys" aria-hidden="true">
                  {section.keys.map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                </span>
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
