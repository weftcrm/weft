// SPDX-License-Identifier: AGPL-3.0-only
// The settings section: the interface language for everyone; with a full
// session, the team (team.tsx, S10, S11), as the person's roles let them see
// it; with a session that passed the second factor, the change of one's own
// password (S09), which needs it (a full session without one, S11, gets a link
// to turn it on instead); and for the owner, the thresholds of the lock and the
// accounts locked now, each with an unlock button (S09); and, to whom reads the
// disk cap (the owner), the disk space of the instance (disk.tsx, S13); and, to
// whom manages them (the owner), the statuses of the contacts (statuses.tsx,
// S15). The forms are in actions.ts; the page shows a refused form again with a
// fixed reason, never with a value typed.
import {
  aiSettings,
  CONVERSATIONS_ID,
  contactRelationCursor,
  LOCKOUT_BOUNDS,
  type LockedAccount,
  type LockoutSettings,
  type PersonActor,
} from "@weft/core";
import type { Block } from "@weft/plugin-ui";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { setLocale } from "../../i18n/actions";
import { LOCALES } from "../../i18n/locale";
import { requestLocale } from "../../i18n/request";
import { type MessageKey, type Translate, translator } from "../../i18n/translate";
import { ENROLMENT_PATH, visitorOf } from "../../lib/access";
import { PREFERENCES_ANCHOR } from "../../lib/appearance";
import { isOwner, lockoutOverview } from "../../lib/auth";
import { instanceCompanyId } from "../../lib/company";
import { STATUSES_ANCHOR } from "../../lib/contact-statuses";
import { CHANNELS_PATH } from "../../lib/conversations";
import { businessPool } from "../../lib/database";
import {
  CHANGE_PASSWORD_ERRORS,
  errorKey,
  LOCKOUT_ERRORS,
  TEAM_DONE,
  TEAM_ERRORS,
} from "../../lib/forms";
import { historyFor, maySearchAuditFor } from "../../lib/history";
import { logEvent } from "../../lib/log";
import { PASSWORD_LENGTH } from "../../lib/password";
import { readPluginMenuView } from "../../lib/plugins-menu";
import { salesAcceptanceEnabled } from "../../lib/sales-acceptance";
import { personOf, readSession } from "../../lib/visitor";
import { Blocks } from "../../ui/blocks";
import { FormError, Input } from "../../ui/input";
import { Room } from "../../ui/room";
import { readRequestAppearance } from "../appearance/read";
import { contactCustomSettingsFor } from "../contacts/custom/read";
import { ContactIndexSettings, CustomFieldSettings } from "../contacts/custom/section";
import { HistorySection } from "../history/section";
import { catalogTaxReadiness, numberingReadable } from "../vendite/access";
import { changeOwnPasswordAction, changeThresholdsAction, unlockAction } from "./actions";
import { Address } from "./address";
import { AssistantPolicy, Assistants, readAssistants } from "./assistants";
import { Calendar } from "./calendar";
import { renderConnectors } from "./connectors";
import { DiskSection, readDiskFor } from "./disk";
import { Meta } from "./meta";
import { PluginsSection, readPluginsFor } from "./plugins";
import { PreferencesSection } from "./preferences";
import { SectionIndex, type SettingsLink } from "./section-index";
import { Sms } from "./sms";
import { readStatusesFor, StatusesSection } from "./statuses";
import { readTeamFor, TeamSection } from "./team";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const t = translator(await requestLocale());
  return { title: `${t("settings.title")} · Weft` };
}

type Query = Record<string, string | string[] | undefined>;

function PasswordSection({ t, query }: { t: Translate; query: Query }) {
  const error = errorKey(CHANGE_PASSWORD_ERRORS, query.password);
  return (
    <section className="room__section" aria-labelledby="settings-password">
      <h2 className="room__heading" id="settings-password">
        {t("settings.password.heading")}
      </h2>
      <p className="room__text">{t("settings.password.intro")}</p>
      <form className="form" action={changeOwnPasswordAction}>
        <FormError
          text={
            error === undefined ? undefined : t(`settings.password.error.${error}`, PASSWORD_LENGTH)
          }
        />
        <Input
          name="current"
          label={t("settings.password.current")}
          type="password"
          autoComplete="current-password"
        />
        <Input
          name="password"
          label={t("settings.password.new")}
          hint={t("settings.password.new.hint", PASSWORD_LENGTH)}
          type="password"
          autoComplete="new-password"
        />
        <Input
          name="confirm"
          label={t("settings.password.confirm")}
          type="password"
          autoComplete="new-password"
        />
        <button type="submit" className="button button--primary">
          {t("settings.password.submit")}
        </button>
      </form>
    </section>
  );
}

const THRESHOLDS = ["maxFailures", "windowMinutes", "lockMinutes"] as const;

/** For a full session without the second factor (S11): the password changes only with one. */
function PasswordHint({ t }: { t: Translate }) {
  return (
    <section className="room__section" aria-labelledby="settings-password">
      <h2 className="room__heading" id="settings-password">
        {t("settings.password.heading")}
      </h2>
      <p className="room__text">{t("settings.password.needsSecondFactor")}</p>
      <p className="room__text">
        <a href={ENROLMENT_PATH}>{t("settings.password.enrol")}</a>
      </p>
    </section>
  );
}

function LockoutSection({
  t,
  query,
  settings,
  locked,
  locale,
}: {
  t: Translate;
  query: Query;
  settings: LockoutSettings;
  locked: readonly LockedAccount[];
  locale: string;
}) {
  const error = errorKey(LOCKOUT_ERRORS, query.lockout);
  const done =
    query.lockout === "saved" || query.lockout === "unlocked" ? query.lockout : undefined;
  // With the time zone of the server beside it, so the owner reads the end of
  // a lock right wherever they are.
  const time = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return (
    <section className="room__section" aria-labelledby="settings-lockout">
      <h2 className="room__heading" id="settings-lockout">
        {t("settings.lockout.heading")}
      </h2>
      <p className="room__text">{t("settings.lockout.intro")}</p>
      {done === undefined ? null : (
        <p className="room__text" role="status">
          {t(`settings.lockout.${done}`)}
        </p>
      )}
      <FormError text={error === undefined ? undefined : t(`settings.lockout.error.${error}`)} />
      <form className="form" action={changeThresholdsAction}>
        {THRESHOLDS.map((name) => (
          <Input
            key={name}
            name={name}
            label={t(`settings.lockout.${name}`)}
            hint={t(`settings.lockout.${name}.hint`, LOCKOUT_BOUNDS[name])}
            type="number"
            inputMode="numeric"
            autoComplete="off"
            min={LOCKOUT_BOUNDS[name].min}
            max={LOCKOUT_BOUNDS[name].max}
            defaultValue={String(settings[name])}
          />
        ))}
        <button type="submit" className="button button--primary">
          {t("settings.lockout.save")}
        </button>
      </form>
      <h3 className="room__heading">{t("settings.lockout.locked.heading")}</h3>
      {locked.length === 0 ? (
        <p className="room__text">{t("settings.lockout.locked.none")}</p>
      ) : (
        <ul className="room__list" data-testid="locked-accounts">
          {locked.map((account) => (
            <li key={account.userId}>
              <form className="form form--inline" action={unlockAction}>
                <span>
                  {t("settings.lockout.locked.until", {
                    name: account.name,
                    email: account.email,
                    time: time.format(account.lockedUntil),
                  })}
                </span>
                <input type="hidden" name="user" value={account.userId} />
                <button type="submit" className="button">
                  {t("settings.lockout.unlock")}
                </button>
              </form>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * What the session of the request may see here. When the session, the owner or
 * the lock cannot be read, the page shows only the language: the parts that
 * need them are hidden, never shown to the wrong person.
 */
async function signedIn(): Promise<{
  full: boolean;
  secondFactor?: boolean;
  person?: PersonActor | undefined;
  overview?: { settings: LockoutSettings; locked: readonly LockedAccount[] };
}> {
  try {
    const session = await readSession(await headers());
    if (visitorOf(session) !== "full" || session === null) return { full: false };
    const person = personOf(session);
    const secondFactor = session.session.secondFactorAt != null;
    if (person === undefined || !(await isOwner(person)))
      return { full: true, secondFactor, person };
    return { full: true, secondFactor, person, overview: await lockoutOverview(person) };
  } catch (error) {
    logEvent("settings.lockout-unavailable", error);
    return { full: false };
  }
}

export default async function SettingsPage({
  searchParams,
}: {
  searchParams?: Promise<Query>;
} = {}) {
  const locale = await requestLocale();
  const t = translator(locale);
  const query = (await searchParams) ?? {};
  const { full, secondFactor, person, overview } = await signedIn();
  const assistants = person && (await readAssistants(person));
  const team = person === undefined ? undefined : await readTeamFor(person);
  const disk = person === undefined ? undefined : await readDiskFor(person);
  const statuses = person === undefined ? undefined : await readStatusesFor(person);
  const historyId = contactRelationCursor(query.historyStatus);
  const history =
    person === undefined || historyId === null
      ? null
      : await historyFor(person, "contact_status", historyId, query.historyAfter);
  const audit = person === undefined ? false : await maySearchAuditFor(person);
  const custom = person === undefined ? null : await contactCustomSettingsFor(person);
  const appearance = person === undefined ? undefined : await readRequestAppearance();
  const plugins = person === undefined ? null : await readPluginsFor(person);
  const language: readonly Block<MessageKey>[] = [
    {
      component: "field",
      input: "choice",
      name: "locale",
      label: "settings.language.label",
      hint: "settings.language.hint",
      options: LOCALES.map((value) => ({ value, label: `settings.language.${value}` as const })),
      value: locale,
    },
    { component: "button", label: "settings.language.save", variant: "primary", submit: true },
  ];
  const personal: SettingsLink[] = [
    { href: "#settings-language", label: t("settings.language.heading"), icon: "message" },
  ];
  if (appearance)
    personal.push({
      href: `#${PREFERENCES_ANCHOR}`,
      label: t("settings.preferences.heading"),
      icon: "palette",
    });
  if (full)
    personal.push({
      href: "#settings-password",
      label: t("settings.password.heading"),
      icon: "lock",
    });
  if (full && person)
    personal.push({ href: "/settings/ai/personal", label: t("personal.title"), icon: "message" });
  if (full && person)
    personal.push({ href: "/knowledge", label: t("knowledge.title"), icon: "message" });
  if (assistants)
    personal.push({ href: "#settings-assistants", label: t("assist.mine"), icon: "message" });
  const company: SettingsLink[] = [];
  const pool = businessPool(),
    tenant = instanceCompanyId();
  const warning =
    overview && person && pool && tenant && (await aiSettings(pool, tenant, person)).warning;
  if (overview) company.push({ href: "/settings/ai", label: t("ai.title"), icon: "sliders" });
  if (overview)
    company.push({ href: "/settings/automation", label: t("automation.title"), icon: "sliders" });
  if (overview && salesAcceptanceEnabled())
    company.push({
      href: "/settings/acceptance",
      label: t("acceptance.title"),
      icon: "check-circle",
    });
  if (person && (await catalogTaxReadiness(person)) !== "denied")
    company.push({ href: "/vendite/tax", label: t("catalog.tax.title"), icon: "tag" });
  if (person && (await numberingReadable(person)))
    company.push({ href: "/vendite/numbering", label: t("numbering.title"), icon: "tag" });
  if (team) company.push({ href: "#team", label: t("settings.team.heading"), icon: "users" });
  if (assistants?.owner)
    company.push({
      href: "#settings-assistant-policy",
      label: t("assist.heading"),
      icon: "sliders",
    });
  if (person && (await readPluginMenuView(person, CONVERSATIONS_ID))?.publisher === "weft")
    company.push({ href: CHANNELS_PATH, label: t("channels.title"), icon: "message" });
  if (plugins)
    company.push({
      href: "#settings-plugins",
      label: t("settings.plugins.heading"),
      icon: "package",
    });
  if (overview)
    company.push({ href: "#settings-lockout", label: t("settings.lockout.heading"), icon: "lock" });
  if (disk)
    company.push({ href: "#settings-disk", label: t("settings.disk.heading"), icon: "grid" });
  const records: SettingsLink[] = [];
  if (custom) {
    records.push({
      href: "#contact-custom-settings",
      label: t("custom.settings.heading"),
      icon: "sliders",
    });
    if (custom.indexes.length)
      records.push({
        href: "#contact-index-settings",
        label: t("custom.index.heading"),
        icon: "search",
      });
  }
  if (statuses)
    records.push({
      href: `#${STATUSES_ANCHOR}`,
      label: t("settings.statuses.heading"),
      icon: "tag",
    });
  records.push({ href: "/records", label: t("records.title"), icon: "arrow-right" });
  return (
    <Room variant="settings" title={t("settings.title")} intro={t("settings.intro")}>
      <div className={person ? "settings" : "settings settings--public"}>
        {person ? (
          <SectionIndex
            label={t("settings.index")}
            groups={[
              { label: t("settings.account"), links: personal },
              { label: t("settings.company"), links: company },
              { label: t("settings.data"), links: records },
            ]}
          />
        ) : null}
        <div className="settings__body">
          {warning && (
            <p role="alert" className="form__notice">
              <a href="/settings/ai">{t("ai.warning")}</a>
            </p>
          )}
          <section className="room__section" aria-labelledby="settings-language">
            <h2 className="room__heading" id="settings-language">
              {t("settings.language.heading")}
            </h2>
            <form className="form" action={setLocale}>
              <Blocks t={t} blocks={language} />
            </form>
          </section>
          {appearance === undefined ? null : (
            <PreferencesSection t={t} appearance={appearance} answer={query.preferences} />
          )}
          {full ? (
            secondFactor ? (
              <PasswordSection t={t} query={query} />
            ) : (
              <PasswordHint t={t} />
            )
          ) : null}
          {assistants && person && (
            <Assistants
              settings={assistants}
              me={person.id}
              locale={locale}
              t={t}
              answer={query.assistants}
            />
          )}
          {team === undefined ? null : (
            <TeamSection
              t={t}
              me={person?.id ?? ""}
              team={team}
              locale={locale}
              connections={assistants?.owner ? assistants.connections : []}
              audit={audit}
              done={errorKey(TEAM_DONE, query.done)}
              error={errorKey(TEAM_ERRORS, query.error)}
            />
          )}
          {assistants?.owner && (
            <AssistantPolicy settings={assistants} t={t} answer={query.assistants} />
          )}
          {person &&
            (await Calendar({
              actor: person,
              locale,
              owner: Boolean(assistants?.owner),
              error: query.calendar === "error",
            }))}
          {person && (await Meta(person, locale, query.meta === "error"))}
          {person && (await Sms(person, locale, query.sms))}
          {person && (await Address(person, locale, query.address === "error"))}
          {overview && person && plugins && (await renderConnectors(person, locale))}
          {plugins === null && person && query.pluginAnswer === "read_owner_required" ? (
            <div id="settings-plugins">
              <FormError text={t("settings.plugins.answer.read_owner_required")} />
            </div>
          ) : null}
          {plugins === null ? null : (
            <PluginsSection
              t={t}
              locale={locale}
              plugins={plugins.plugins}
              sales={plugins.sales}
              reads={plugins.reads}
              failures={plugins.failures}
              screenless={plugins.screenless}
              documents={plugins.documents}
              imports={plugins.imports}
              barrier={plugins.barrier}
              answer={query.pluginAnswer}
              issue={query.pluginIssue}
              opened={query.pluginOpen}
            />
          )}
          {overview === undefined ? null : (
            <LockoutSection
              t={t}
              query={query}
              settings={overview.settings}
              locked={overview.locked}
              locale={locale}
            />
          )}
          {disk === undefined ? null : (
            <DiskSection t={t} view={disk} answer={query.disk} locale={locale} />
          )}
          {custom === null ? null : (
            <>
              <CustomFieldSettings t={t} view={custom} answer={query.customDefinition} />
              <ContactIndexSettings t={t} view={custom} answer={query.customIndex} />
            </>
          )}
          {statuses === undefined ? null : (
            <StatusesSection t={t} {...statuses} answer={query.statuses} />
          )}
          {history === null || historyId === null ? null : (
            <HistorySection
              t={t}
              locale={locale}
              kind="contact_status"
              id={historyId}
              history={history}
              answer={query.historyAnswer}
            />
          )}
        </div>
      </div>
    </Room>
  );
}
