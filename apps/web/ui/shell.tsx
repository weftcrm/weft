// SPDX-License-Identifier: AGPL-3.0-only
import type { Appearance } from "@weft/core";
import Link from "next/link";
import type { ReactNode } from "react";
import { findContactsAction } from "../app/contacts/actions";
import type { MessageKey, Translate } from "../i18n/translate";
import { SIGN_OUT_PATH } from "../lib/access";
import { APPEARANCE_PATH, PREFERENCES_ANCHOR } from "../lib/appearance";
import { bellCount, NOTIFICATIONS_PATH } from "../lib/notifications";
import { CompactMenu } from "./compact-menu";
import { Icon, routeIcon } from "./icon";
import { Logo } from "./logo";
import { NavLink } from "./nav-link";
import { type Command, Shortcuts, type ShortcutTexts } from "./shortcuts";
import { Threads } from "./threads";

/** The sections of the main menu, in menu order, with their G sequence. */
export const SECTIONS = [
  { href: "/contacts", label: "nav.contacts", keys: ["G", "C"] },
  { href: "/agenda", label: "nav.agenda", keys: ["G", "A"] },
  { href: "/settings", label: "nav.settings", keys: ["G", ","] },
] as const satisfies readonly { href: string; label: MessageKey; keys: readonly string[] }[];

/** The commands of the command bar: the sections, then the actions. */
export type ShellSection =
  | {
      href: string;
      label: MessageKey;
      keys: readonly string[];
    }
  | {
      href: string;
      title: string;
      keys: readonly string[];
    };

function sectionText(section: ShellSection, t: Translate): string {
  return "title" in section ? section.title : t(section.label);
}

function commands(
  t: Translate,
  appearance: Appearance | undefined,
  extra: readonly ShellSection[],
  signedIn: boolean,
  records: boolean,
  bell: number | undefined,
): Command[] {
  const go = t("shell.command.go");
  const act = t("shell.command.actions");
  const list: Command[] = [...SECTIONS, ...extra].map((section) => ({
    id: section.href.slice(1),
    label: sectionText(section, t),
    group: go,
    href: section.href,
    keys: section.keys,
  }));
  if (!signedIn) return list;
  list.unshift({ id: "home", label: t("nav.home"), group: go, href: "/", keys: ["G", "H"] });
  if (bell !== undefined) {
    list.push({
      id: "notifications",
      label: t("nav.notifications"),
      group: go,
      href: NOTIFICATIONS_PATH,
      keys: ["G", "N"],
    });
  }
  if (records) {
    list.push({ id: "records", label: t("records.title"), group: go, href: "/records" });
  }
  list.push({
    id: "preferences",
    label: t("settings.preferences.heading"),
    group: act,
    href: `/settings#${PREFERENCES_ANCHOR}`,
  });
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

function shortcutTexts(
  t: Translate,
  extra: readonly ShellSection[],
  signedIn: boolean,
  bell: number | undefined,
): ShortcutTexts {
  const list: { keys: readonly string[]; text: string }[] = [
    { keys: ["⌘", "K"], text: t("shell.shortcuts.command") },
    { keys: ["G", "C"], text: t("shell.shortcuts.contacts") },
    { keys: ["G", "A"], text: t("shell.shortcuts.agenda") },
  ];
  if (signedIn)
    list.push(
      { keys: ["G", "H"], text: t("shell.shortcuts.home") },
      { keys: ["J", "K"], text: t("shell.shortcuts.rows") },
      { keys: ["M"], text: t("shell.shortcuts.dealStage") },
      { keys: [t("shell.space")], text: t("shell.shortcuts.preview") },
      { keys: ["↵"], text: t("shell.shortcuts.open") },
      { keys: ["⌘", "↵"], text: t("shell.shortcuts.submit") },
    );
  if (extra.some((section) => section.href === "/vendite")) {
    list.push({ keys: ["G", "V"], text: t("shell.shortcuts.vendite") });
  }
  list.push({ keys: ["G", ","], text: t("shell.shortcuts.settings") });
  if (bell !== undefined) {
    list.push({ keys: ["G", "N"], text: t("shell.shortcuts.notifications") });
  }
  list.push(
    { keys: ["/"], text: t("shell.shortcuts.search") },
    { keys: ["?"], text: t("shell.shortcuts.help") },
  );
  return {
    search: t("shell.search"),
    actions: t("shell.command.actions"),
    placeholder: t(signedIn ? "shell.command.signedIn" : "shell.command.placeholder"),
    context: t("shell.command.context"),
    contacts: t("nav.contacts"),
    searchContacts: t("shell.command.contact"),
    prompt: t("shell.command.contacts"),
    searching: t("shell.command.searching"),
    unavailable: t("shell.command.unavailable"),
    hidden: t("contacts.hidden"),
    about: t("shell.command.help"),
    identity: t("shell.command.identity"),
    registered: t("shell.command.registered"),
    off: t("shell.shortcuts.off"),
    keys: t("shell.shortcuts.keys"),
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
  signedIn = false,
  records = false,
  children,
}: {
  t: Translate;
  locale?: string;
  bell?: number | undefined;
  appearance?: Appearance;
  extra?: readonly ShellSection[];
  signedIn?: boolean;
  /** True when this person can read the record-type catalogue. */
  records?: boolean;
  children: ReactNode;
}) {
  const sections: ShellSection[] = signedIn
    ? [
        { href: "/", label: "nav.home", keys: ["G", "H"] },
        ...SECTIONS.slice(0, 2),
        ...extra,
        SECTIONS[2],
      ]
    : [...SECTIONS, ...extra];
  return (
    <div className="shell">
      <a className="shell__skip" href="#content">
        {t("shell.skipToContent")}
      </a>
      <header className="shell__header">
        <div className="shell__masthead">
          <Link className="shell__brand" href="/" aria-label={t("nav.home")}>
            <Logo className="logo" />
          </Link>
          <CompactMenu label={t("shell.compact")} />
        </div>
        <Shortcuts
          commands={commands(t, appearance, extra, signedIn, records, bell)}
          texts={shortcutTexts(t, extra, signedIn, bell)}
          lookup={signedIn ? findContactsAction : undefined}
        />
        <nav className="shell__nav" aria-label={t("shell.navigation")}>
          <span className="eyebrow shell__label">{t("shell.workspace")}</span>
          <ul className="shell__menu">
            {sections.map((section) => (
              <li key={section.href} data-path={section.href}>
                <Icon name={routeIcon(section.href)} />
                <NavLink href={section.href}>
                  {"title" in section ? <bdi>{section.title}</bdi> : t(section.label)}
                </NavLink>
                {section.keys.length > 0 ? (
                  <span className="keys" aria-hidden="true">
                    {section.keys.map((key) => (
                      <kbd key={key}>{key}</kbd>
                    ))}
                  </span>
                ) : null}
              </li>
            ))}
            {bell === undefined ? null : (
              <li data-path={NOTIFICATIONS_PATH}>
                <Icon name="bell" />
                <NavLink
                  href={NOTIFICATIONS_PATH}
                  label={
                    bell > 0
                      ? t("shell.bell.unread", { count: bellCount(bell) })
                      : t("shell.bell.none")
                  }
                >
                  <span className="shell__bell">
                    <span aria-hidden="true">{t("nav.notifications")}</span>
                    {bell > 0 ? (
                      <span className="shell__badge" aria-hidden="true">
                        {bellCount(bell)}
                      </span>
                    ) : null}
                  </span>
                </NavLink>
                {bell === 0 ? (
                  <span className="keys" aria-hidden="true">
                    <kbd>G</kbd>
                    <kbd>N</kbd>
                  </span>
                ) : null}
              </li>
            )}
          </ul>
        </nav>
        <Threads />
        {signedIn ? (
          <form action={SIGN_OUT_PATH} method="post" className="shell__exit">
            <button
              type="submit"
              className="shell__link"
              aria-label={t("twoFactor.signOut")}
              title={t("twoFactor.signOut")}
            >
              <Icon name="exit" />
              {t("twoFactor.signOut")}
            </button>
          </form>
        ) : null}
      </header>
      <div className="shell__content" id="content" tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
