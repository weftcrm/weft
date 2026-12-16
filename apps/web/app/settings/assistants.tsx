// SPDX-License-Identifier: AGPL-3.0-only
import type { PersonActor } from "@weft/core";
import { type AssistantSettings, assistantSettings, type Connection } from "@weft/core/assistants";
import type { Locale } from "../../i18n/locale";
import type { MessageKey, Translate } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { FormError } from "../../ui/input";
import { assistantAction } from "./assistant-actions";
import { PersonalKey } from "./personal-key";

export async function readAssistants(person: PersonActor) {
  const pool = businessPool(),
    company = instanceCompanyId();
  if (!pool || !company) return;
  try {
    return await assistantSettings(pool, company, person);
  } catch (error) {
    // A rolling install can serve Settings before the migration runs.
    if (!["42501", "42883"].includes((error as { code: string }).code)) throw error;
  }
}

export function Connections({
  connections,
  locale,
  t,
}: {
  connections: Connection[];
  locale: string;
  t: Translate;
}) {
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  return (
    <ul className="assistant-list">
      {connections.map((c) => (
        <li key={c.id}>
          <div className="assistant-connection">
            <div className="assistant-identity">
              <strong>
                <bdi>{c.label}</bdi>
              </strong>{" "}
              {c.kind === "key" && c.expiresAt && (
                <span className="assistant-detail">
                  {t("assist.key")} ·{" "}
                  {t("assist.expires", { time: `${date.format(new Date(c.expiresAt))} UTC` })}
                </span>
              )}
              {c.origin && <bdi dir="ltr">{c.origin}</bdi>}
            </div>
            <p className="assistant-detail">
              {t(`assist.${c.level}`)} ·{" "}
              {c.lastUse
                ? t("assist.last", { time: `${date.format(new Date(c.lastUse))} UTC` })
                : t("assist.never")}
            </p>
          </div>
          <form action={assistantAction}>
            <input type="hidden" name="target" value={c.id} />
            <button className="button" name="operation" value="disconnect" type="submit">
              {t("assist.disconnect")}
              <span className="visually-hidden"> {c.label}</span>
            </button>
          </form>
        </li>
      ))}
    </ul>
  );
}

function Toggle({
  target,
  label,
  enabled,
  t,
}: {
  target: string;
  label: string;
  enabled: boolean;
  t: Translate;
}) {
  return (
    <li>
      <span>{label}</span>
      <form action={assistantAction}>
        <input type="hidden" name="target" value={target} />
        <button
          type="submit"
          className="assistant-switch"
          role="switch"
          aria-checked={enabled}
          aria-label={label}
          name="operation"
          value={enabled ? "disable" : "enable"}
        >
          {t(enabled ? "assist.on" : "assist.off")}
        </button>
      </form>
    </li>
  );
}

export function Assistants({
  settings,
  t,
  me,
  locale,
  answer,
}: {
  settings: AssistantSettings;
  t: Translate;
  me: string;
  locale: Locale;
  answer: string | string[] | undefined;
}) {
  const mine = settings.connections.filter((c) => c.person === me);
  return (
    <section className="room__section" aria-labelledby="settings-assistants">
      <h2 className="room__heading" id="settings-assistants">
        {t("assist.mine")}
      </h2>
      <FormError text={answer === "failed" ? t("assist.failed") : undefined} />
      <p className="room__text">
        {t("assist.about")} {t("assist.duration")}
      </p>
      {mine.length ? (
        <Connections connections={mine} locale={locale} t={t} />
      ) : (
        <p className="room__text">{t(settings.eligible ? "assist.none" : "assist.ineligible")}</p>
      )}
      {settings.eligible && <PersonalKey locale={locale} />}
    </section>
  );
}

export function AssistantPolicy({
  settings,
  t,
  answer,
}: {
  settings: AssistantSettings;
  t: Translate;
  answer: string | string[] | undefined;
}) {
  if (!settings.owner) return null;
  return (
    <section className="room__section" aria-labelledby="settings-assistant-policy">
      <h2 className="room__heading" id="settings-assistant-policy">
        {t("assist.heading")}
      </h2>
      <FormError text={answer === "policy" ? t("assist.failed") : undefined} />
      <p className="room__text">{t("assist.policy")}</p>
      <ul className="assistant-list assistant-company">
        <Toggle target="company" label={t("assist.company")} enabled={settings.enabled} t={t} />
      </ul>
      <h3 className="field__label" id="assistant-roles">
        {t("assist.roles")}
      </h3>
      <ul className="assistant-list assistant-roles" aria-labelledby="assistant-roles">
        {settings.roles.map((role) => (
          <Toggle
            key={role.id}
            target={role.id}
            label={role.name ?? t(`settings.team.role.${role.readyKey}` as MessageKey)}
            enabled={role.allowed}
            t={t}
          />
        ))}
      </ul>
    </section>
  );
}
