// SPDX-License-Identifier: AGPL-3.0-only
import { resolve } from "node:path";
import { listPlugins, type PersonActor, PLUGIN_ANSWERS, type PluginInstallation } from "@weft/core";
import { targetBarrierStatus } from "@weft/core/plugin-barrier";
import { formatManifestIssue, isManifestErrorCode } from "@weft/plugin-manifest";
import saluti from "@weft/plugin-saluti/manifest.json";
import type { Locale } from "../../i18n/locale";
import type { Translate } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { FormError } from "../../ui/input";
import { submitPluginAction } from "./plugins-actions";

export async function readPluginsFor(person: PersonActor) {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return null;
  try {
    return await listPlugins(pool, companyId, person);
  } catch (error) {
    logEvent("plugins.unavailable", error);
    return null;
  }
}

function issueText(locale: Locale, value: unknown): string | undefined {
  return isManifestErrorCode(value)
    ? formatManifestIssue({ code: value, path: "manifest" }, locale)
    : undefined;
}

function SalutiButton({ t, label }: { t: Translate; label: "install" | "restore" }) {
  return (
    <form className="form form--inline" action={submitPluginAction}>
      <input type="hidden" name="operation" value="saluti" />
      <button type="submit" className="button">
        {t(`settings.plugins.saluti.${label}`)}
      </button>
    </form>
  );
}

export async function PluginsSection({
  t,
  locale,
  plugins,
  answer,
  issue,
}: {
  t: Translate;
  locale: Locale;
  plugins: readonly PluginInstallation[];
  answer: unknown;
  issue: unknown;
}) {
  const feedback = ([...PLUGIN_ANSWERS, "manifest", "unavailable"] as const).find(
    (code) => code === answer,
  );
  const done = ["installed", "enabled", "disabled", "restored", "uninstalled", "unchanged"];
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const hasSaluti = plugins.some((plugin) => plugin.plugin_id === saluti.id);
  const barrier = await targetBarrierStatus(resolve(process.cwd(), "../.."));
  return (
    <section className="room__section" aria-labelledby="settings-plugins">
      <h2 className="room__heading" id="settings-plugins">
        {t("settings.plugins.heading")}
      </h2>
      {barrier === "barrier_ready" ? null : (
        <p className="room__text" data-code={barrier}>
          {t(`settings.plugins.${barrier}`)}
        </p>
      )}
      {feedback === undefined ? null : done.includes(feedback) ? (
        <p className="room__text" role="status">
          {t(`settings.plugins.answer.${feedback}`)}
        </p>
      ) : (
        <FormError
          text={
            (feedback === "manifest" && issueText(locale, issue)) ||
            t(`settings.plugins.answer.${feedback}`)
          }
        />
      )}
      <form className="form form--inline" action={submitPluginAction}>
        <input type="hidden" name="operation" value="install" />
        <label>
          {t("settings.plugins.manifest")}
          <input type="file" name="manifest" accept=".json,application/json" required />
        </label>
        <button type="submit" className="button">
          {t("settings.plugins.install")}
        </button>
      </form>
      {hasSaluti ? null : <SalutiButton t={t} label="install" />}
      {plugins.length === 0 ? null : (
        <ul className="room__list">
          {plugins.map((plugin) => {
            const demo = plugin.plugin_id === saluti.id && plugin.publisher === saluti.publisher;
            return (
              <li key={plugin.plugin_id}>
                <p>
                  <strong>{demo ? "Saluti" : plugin.plugin_id}</strong>{" "}
                  {t("settings.plugins.identity", {
                    version: plugin.version,
                    publisher: plugin.publisher,
                  })}
                </p>
                <p>{t(`settings.plugins.state.${plugin.state}`)}</p>
                {plugin.state === "uninstalled_retained" && plugin.retain_until !== null ? (
                  <p>
                    {t("settings.plugins.deadline", { date: time.format(plugin.retain_until) })}
                  </p>
                ) : null}
                {plugin.state === "uninstalled_retained" ? null : (
                  <form className="form form--inline" action={submitPluginAction}>
                    <input type="hidden" name="plugin" value={plugin.plugin_id} />
                    {plugin.state === "disabled" ? (
                      <button className="button" type="submit" name="operation" value="enable">
                        {t("settings.plugins.enable")}
                      </button>
                    ) : (
                      <button className="button" type="submit" name="operation" value="disable">
                        {t("settings.plugins.disable")}
                      </button>
                    )}
                    <button className="button" type="submit" name="operation" value="uninstall">
                      {t("settings.plugins.remove")}
                    </button>
                  </form>
                )}
                {demo && plugin.state === "uninstalled_retained" ? (
                  <SalutiButton t={t} label="restore" />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
