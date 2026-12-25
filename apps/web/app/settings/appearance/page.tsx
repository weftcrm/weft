// SPDX-License-Identifier: AGPL-3.0-only
// Settings → Company appearance (slice S24b): the theme editor, for a person
// whose roles update the company theme, with the history of the changes and
// their undo (S19). Anyone else reads the theme in use and who can change it.
import { COMPANY_THEME_CHANGED_REF } from "@weft/core";
import { FONT_NAMES, scaledStyle } from "@weft/theme";
import type { Metadata } from "next";
import en from "../../../i18n/messages/en.json";
import { requestLocale } from "../../../i18n/request";
import { type MessageKey, translator } from "../../../i18n/translate";
import { PREFERENCES_ANCHOR, THEME_ANSWERS } from "../../../lib/appearance";
import { instanceCompanyId } from "../../../lib/company";
import { errorKey } from "../../../lib/forms";
import { historyFor } from "../../../lib/history";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { readRequestAppearance } from "../../appearance/read";
import { viewer } from "../../contacts/read";
import { HistorySection } from "../../history/section";
import { applyThemeAction } from "./actions";
import { type EditorTexts, ThemeEditor } from "./editor";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("appearance.title")} · Weft` };
}

type Query = Record<string, string | string[] | undefined>;

/** The texts the editor draws in the browser: only these, in the person's language. */
const EDITOR_PREFIXES = [
  "appearance.",
  "settings.preferences.mode.",
  "nav.",
  "contacts.status.ready.",
  "activities.kind.",
] as const;
const EDITOR_KEYS = (Object.keys(en) as MessageKey[]).filter(
  (key) =>
    EDITOR_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    key === "contacts.create" ||
    key === "agenda.title" ||
    key === "agenda.today" ||
    key === "agenda.list",
);

export default async function AppearancePage({
  searchParams,
}: {
  searchParams?: Promise<Query>;
} = {}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const query = (await searchParams) ?? {};
  const person = await viewer();
  const appearance = await readRequestAppearance();
  const companyId = instanceCompanyId();
  const answer = errorKey(THEME_ANSWERS, query.theme);
  const history =
    person === undefined || companyId === undefined || !appearance.canChangeTheme
      ? null
      : await historyFor(person, "company_theme", companyId, query.historyAfter);
  const texts: EditorTexts = Object.fromEntries(EDITOR_KEYS.map((key) => [key, t(key)]));
  return (
    <Room
      variant="editor"
      title={t("appearance.title")}
      intro={t(appearance.canChangeTheme ? "appearance.intro" : "appearance.readonly")}
      before={
        <a className="back" href={`/settings#${PREFERENCES_ANCHOR}`}>
          <Icon name="arrow-left" size={15} />
          {t("appearance.back")}
        </a>
      }
    >
      {answer === undefined ? null : (
        <p
          className={answer === "applied" ? "form__notice" : "form__error"}
          role={answer === "applied" ? "status" : "alert"}
        >
          {t(`appearance.answer.${answer}`)}
        </p>
      )}
      {appearance.canChangeTheme ? (
        <ThemeEditor
          key={appearance.themeRevision ?? "default"}
          current={appearance.theme}
          initialMode={appearance.mode}
          reference={COMPANY_THEME_CHANGED_REF}
          revision={appearance.themeRevision}
          texts={texts}
          apply={applyThemeAction}
        />
      ) : (
        <div className="theme-saved">
          <span className="theme__sample" aria-hidden="true">
            <span>Aa</span>
            <span className="theme__lines" />
          </span>
          <dl>
            <div>
              <dt>{t("appearance.colour")}</dt>
              <dd>{appearance.theme.accent}</dd>
            </div>
            <div>
              <dt>{t("appearance.font")}</dt>
              <dd>{FONT_NAMES[appearance.theme.font]}</dd>
            </div>
            <div>
              <dt>{t("appearance.size")}</dt>
              <dd>
                {t(`appearance.size.${appearance.theme.size}`)} ·{" "}
                {scaledStyle(14, 20, appearance.theme.size)[0]}
              </dd>
            </div>
            <div>
              <dt>{t("appearance.radius")}</dt>
              <dd>{t("appearance.radius.value", { px: appearance.theme.radius })}</dd>
            </div>
          </dl>
        </div>
      )}
      {history === null || companyId === undefined ? null : (
        <HistorySection
          t={t}
          locale={locale}
          kind="company_theme"
          id={companyId}
          history={history}
          answer={query.historyAnswer}
        />
      )}
    </Room>
  );
}
