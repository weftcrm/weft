// SPDX-License-Identifier: AGPL-3.0-only
import { resolve } from "node:path";
import {
  ACTIVE_CUSTOMERS,
  AFTER_SALES,
  CONVERSATIONS_ID,
  listPluginImports,
  listPluginIntegrityFailures,
  listPlugins,
  ORBIO,
  type PersonActor,
  PLUGIN_ANSWERS,
  type PluginImport,
  type PluginInstallation,
  personalDocumentCounts,
  pluginNeedsReleaseRestore,
  pluginsWithUnreadableScreens,
  pluginToolSettings,
  SURPLUS,
  salesOptions,
  VENDITE_ID,
} from "@weft/core";
import { type BarrierCode, targetBarrierStatus } from "@weft/core/plugin-barrier";
import { formatManifestIssue, isManifestErrorCode } from "@weft/plugin-manifest";
import type { Locale } from "../../i18n/locale";
import type { Translate } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool, pluginHostPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { SALUTI } from "../../lib/saluti";
import { FormError } from "../../ui/input";
import { PluginImportForm } from "./plugin-import-form";
import { submitPluginAction } from "./plugins-actions";
import { PrivatePluginForm } from "./private-plugin-form";

/** The plugins that are on and have a screen whose files Weft cannot read or check. */
async function unreadableScreens(companyId: string, plugins: readonly PluginInstallation[]) {
  const declared = Object.fromEntries(
    plugins.flatMap(({ plugin_id, state, privatePackage }) =>
      state === "enabled" && privatePackage?.screens ? [[plugin_id, privatePackage.screens]] : [],
    ),
  );
  if (Object.keys(declared).length === 0) return [];
  try {
    const host = pluginHostPool();
    if (host) return await pluginsWithUnreadableScreens(host, companyId, declared);
  } catch (error) {
    logEvent("plugins.unavailable", error);
  }
  return Object.keys(declared);
}

/** The past imports of each plugin that takes a settings file. Empty for anybody but the owner. */
async function readImports(
  companyId: string,
  person: PersonActor,
  plugins: readonly PluginInstallation[],
) {
  const imports = new Map<string, readonly PluginImport[]>();
  const pool = businessPool();
  try {
    for (const { plugin_id, state, privatePackage } of plugins) {
      if (!pool || state !== "enabled" || !privatePackage?.imports) continue;
      const past = await listPluginImports(pool, companyId, person, plugin_id);
      if (past) imports.set(plugin_id, past);
    }
  } catch (error) {
    // The other parts of the page do not depend on the imports.
    logEvent("plugins.unavailable", error);
  }
  return imports;
}

export async function readPluginsFor(person: PersonActor) {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return null;
  try {
    const plugins = await listPlugins(pool, companyId, person, { checkManifests: true });
    if (plugins === null) return null;
    const [sales, failures, barrier, screenless, documents, imports] = await Promise.all([
      salesOptions(pool, companyId, person),
      listPluginIntegrityFailures(pool, companyId, person),
      targetBarrierStatus(resolve(process.cwd(), "../..")),
      unreadableScreens(companyId, plugins),
      personalDocumentCounts(pool, companyId, person),
      readImports(companyId, person, plugins),
    ]);
    return {
      plugins,
      failures,
      barrier,
      screenless,
      documents,
      imports,
      sales,
      reads: plugins.some((p) => p.privatePackage)
        ? await pluginToolSettings(pool, companyId, person)
        : [],
    };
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

export function PluginsSection({
  t,
  locale,
  plugins,
  sales = [],
  reads = [],
  failures,
  screenless,
  documents,
  imports,
  barrier,
  answer,
  issue,
}: {
  t: Translate;
  locale: Locale;
  reads?: Awaited<ReturnType<typeof pluginToolSettings>>;
  sales?: Awaited<ReturnType<typeof salesOptions>>;
  plugins: readonly PluginInstallation[];
  failures: readonly string[];
  /** Plugins with a screen that does not open. */
  screenless: readonly string[];
  /** How many documents of people each plugin holds. */
  documents: ReadonlyMap<string, number>;
  /** The past imports of each plugin that this person can import a file into. */
  imports?: ReadonlyMap<string, readonly PluginImport[]>;
  barrier: BarrierCode;
  answer: unknown;
  issue: unknown;
}) {
  const feedback = (
    [
      ...PLUGIN_ANSWERS,
      "read_owner_required",
      "barrier",
      "bound",
      "documents",
      "incompatible",
      "manifest",
      "unavailable",
    ] as const
  ).find((code) => code === answer);
  const done = [
    "bound",
    "installed",
    "upgraded",
    "enabled",
    "disabled",
    "restored",
    "uninstalled",
    "unchanged",
  ];
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const active = new Set(plugins.filter((p) => p.state === "enabled").map((p) => p.plugin_id));
  const names = new Map<string, number>();
  for (const read of reads) {
    if (read.active === false || !read.enabled || !active.has(read.plugin_id)) continue;
    const name = read.action.replaceAll(".", "_");
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const hasSaluti = plugins.some((plugin) => plugin.plugin_id === SALUTI.id);
  return (
    <section className="room__section" aria-labelledby="settings-plugins">
      <h2 className="room__heading" id="settings-plugins">
        {t("settings.plugins.heading")}
      </h2>
      {barrier === "barrier_ready" ? null : (
        <p className="room__text plugin-status" data-code={barrier}>
          {t(`settings.plugins.${barrier}`)}
        </p>
      )}
      {feedback === undefined ? null : done.includes(feedback) ? (
        <p className="form__notice" role="status">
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
          <input
            className="field__input"
            type="file"
            name="manifest"
            accept=".json,application/json"
            required
          />
        </label>
        {feedback === "erasure_review" ? (
          <label>
            <input type="checkbox" name="erasure" value="yes" required />{" "}
            {t("settings.plugins.private.erasureAccept")}
          </label>
        ) : null}
        <button type="submit" className="button">
          {t("settings.plugins.install")}
        </button>
      </form>
      <PrivatePluginForm locale={locale} />
      {!plugins.some((p) => p.plugin_id === "com.weft.google-calendar") && (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="google-calendar">
            {locale === "it" ? "Installa Google Calendar" : "Install Google Calendar"}
          </button>
        </form>
      )}
      {!plugins.some((p) => p.plugin_id === "com.weft.meta") && (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="meta">
            {locale === "it" ? "Installa Meta Lead Ads" : "Install Meta Lead Ads"}
          </button>
        </form>
      )}
      {!plugins.some((p) => p.plugin_id === "com.weft.sms") && (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="sms">
            {locale === "it" ? "Installa SMS" : "Install SMS"}
          </button>
        </form>
      )}
      {plugins.some((plugin) => plugin.plugin_id === AFTER_SALES) ? null : (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="after-sales">
            {t("settings.plugins.afterSales.install")}
          </button>
        </form>
      )}
      {plugins.some((plugin) => plugin.plugin_id === ORBIO) ? null : (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="orbio">
            {t("settings.plugins.orbio.install")}
          </button>
        </form>
      )}
      {plugins.some((plugin) => plugin.plugin_id === SURPLUS) ? null : (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="surplus">
            {t("settings.plugins.surplus.install")}
          </button>
        </form>
      )}
      {plugins.some((plugin) => plugin.plugin_id === ACTIVE_CUSTOMERS) ? null : (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="active-customers">
            {t("settings.plugins.activeCustomers.install")}
          </button>
        </form>
      )}
      {plugins.some((plugin) => plugin.plugin_id === CONVERSATIONS_ID) ? null : (
        <form action={submitPluginAction}>
          <button type="submit" className="button" name="operation" value="conversations">
            {t("settings.plugins.conversations.install")}
          </button>
        </form>
      )}
      {plugins.some(
        (plugin) => plugin.plugin_id === CONVERSATIONS_ID && plugin.state === "enabled",
      ) && !plugins.some((plugin) => plugin.plugin_id === "com.weft.email") ? (
        <form action={submitPluginAction}>
          <button className="button" type="submit" name="operation" value="email">
            {t("settings.plugins.email.install")}
          </button>
        </form>
      ) : null}
      {plugins.some((p) => p.plugin_id === CONVERSATIONS_ID && p.state === "enabled") &&
      !plugins.some((p) => p.plugin_id === "com.weft.whatsapp-business") ? (
        <form action={submitPluginAction}>
          <button className="button" type="submit" name="operation" value="whatsapp-business">
            {t("wa.install")}
          </button>
        </form>
      ) : null}
      {plugins.some((p) => p.plugin_id === CONVERSATIONS_ID && p.state === "enabled") &&
      !plugins.some((p) => p.plugin_id === "com.weft.whatsapp-web") ? (
        <form action={submitPluginAction}>
          <button className="button" type="submit" name="operation" value="whatsapp-web">
            {t("webLine.install")}
          </button>
        </form>
      ) : null}
      {hasSaluti ? null : <SalutiButton t={t} label="install" />}
      {plugins.length === 0 ? null : (
        <ul className="room__list">
          {plugins.map((plugin) => {
            const option = sales.find((row) => row.plugin === plugin.plugin_id);
            const held = documents.get(plugin.plugin_id) ?? 0;
            const demo = plugin.plugin_id === SALUTI.id && plugin.publisher === SALUTI.publisher;
            return (
              <li key={plugin.plugin_id}>
                <p>
                  <strong>{demo ? "Saluti" : plugin.plugin_id}</strong>{" "}
                  {t("settings.plugins.identity", {
                    version: plugin.version,
                    publisher: plugin.publisher,
                  })}
                </p>
                {plugin.privatePackage ? (
                  <p>
                    {t(`settings.plugins.private.badge.${plugin.privatePackage.review_mode}`, {
                      key: plugin.privatePackage.publisher_key.slice(0, 16),
                      digest: plugin.privatePackage.package_digest.slice(0, 16),
                    })}
                  </p>
                ) : null}
                {plugin.privatePackage?.previousVersion &&
                plugin.state !== "uninstalled_retained" ? (
                  <form action={submitPluginAction}>
                    <input type="hidden" name="plugin" value={plugin.plugin_id} />
                    <input
                      type="hidden"
                      name="digest"
                      value={plugin.privatePackage.package_digest}
                    />
                    {/* Needed only when the previous package erases less. */}
                    <label>
                      <input type="checkbox" name="erasure" value="yes" />{" "}
                      {t("settings.plugins.private.erasureAccept")}
                    </label>
                    <button
                      type="submit"
                      className="button"
                      name="operation"
                      value="restoreVersion"
                    >
                      {t("settings.plugins.private.rollback", {
                        version: plugin.privatePackage.previousVersion,
                      })}
                    </button>
                  </form>
                ) : null}
                <p>{t(`settings.plugins.state.${plugin.state}`)}</p>
                {reads
                  .filter((r) => r.plugin_id === plugin.plugin_id)
                  .map((r) => (
                    <form key={r.action} className="form" action={submitPluginAction}>
                      {r.active !== false &&
                      r.enabled &&
                      active.has(r.plugin_id) &&
                      (names.get(r.action.replaceAll(".", "_")) ?? 0) > 1 ? (
                        <FormError text={t("settings.plugins.read.ambiguous")} />
                      ) : null}
                      <input type="hidden" name="installation" value={r.installation} />
                      <input type="hidden" name="digest" value={r.digest} />
                      <input type="hidden" name="action" value={r.action} />
                      <p>
                        {r.op && r.op !== "read"
                          ? t("settings.plugins.write.scope", {
                              op: r.op,
                              resource: r.resource,
                              key: r.fields.join(", "),
                              risk: r.risk ?? "",
                            })
                          : t("settings.plugins.read.scope", {
                              resource: r.resource,
                              fields: r.fields.join(", "),
                            })}
                      </p>
                      <button
                        className="button"
                        type="submit"
                        name="operation"
                        disabled={r.op !== "read" && r.active === false && !r.enabled}
                        value={
                          r.op && r.op !== "read"
                            ? r.enabled
                              ? "write-off"
                              : "write-on"
                            : r.enabled
                              ? "read-off"
                              : "read-on"
                        }
                      >
                        {t(
                          r.enabled
                            ? r.op && r.op !== "read"
                              ? "settings.plugins.write.off"
                              : "settings.plugins.read.off"
                            : r.op && r.op !== "read"
                              ? "settings.plugins.write.on"
                              : "settings.plugins.read.on",
                          {
                            name: "plugin_" + r.action.replaceAll(".", "_"),
                          },
                        )}
                      </button>
                    </form>
                  ))}
                {plugin.manifestIssue ? (
                  <FormError
                    text={t("settings.plugins.manifest_invalid", {
                      issue: formatManifestIssue(plugin.manifestIssue, locale),
                    })}
                  />
                ) : null}
                {option?.offers.map((cap) =>
                  option.bound.includes(cap) ? (
                    <p key={cap}>{t("settings.plugins.bound", { cap })}</p>
                  ) : option.may_bind ? (
                    <form key={cap} className="form form--inline" action={submitPluginAction}>
                      <input type="hidden" name="operation" value="bind" />
                      <input type="hidden" name="plugin" value={plugin.plugin_id} />
                      <button type="submit" className="button" name="capability" value={cap}>
                        {t("settings.plugins.bind", { cap })}
                      </button>
                    </form>
                  ) : null,
                )}
                {option?.dependants.length ? (
                  <p className="form__notice" role="status">
                    {t("settings.plugins.suspend", { plugins: option.dependants.join(", ") })}
                  </p>
                ) : null}
                {feedback !== "release_mismatch" &&
                plugin.state !== "uninstalled_retained" &&
                pluginNeedsReleaseRestore(plugin) ? (
                  <FormError text={t("settings.plugins.answer.release_mismatch")} />
                ) : null}
                {feedback !== "integrity_mismatch" && failures.includes(plugin.plugin_id) ? (
                  <FormError
                    text={t(
                      plugin.privatePackage
                        ? "settings.plugins.private.quarantine"
                        : "settings.plugins.answer.integrity_mismatch",
                    )}
                  />
                ) : null}
                {screenless.includes(plugin.plugin_id) ? (
                  <FormError text={t("settings.plugins.private.screens")} />
                ) : null}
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
                    {held > 0 ? null : (
                      <button className="button" type="submit" name="operation" value="uninstall">
                        {t("settings.plugins.remove")}
                      </button>
                    )}
                  </form>
                )}
                {held > 0 && plugin.state !== "uninstalled_retained" ? (
                  <form className="form" action={submitPluginAction}>
                    <input type="hidden" name="plugin" value={plugin.plugin_id} />
                    <p>
                      {t(`settings.plugins.documents.${held === 1 ? "one" : "many"}`, {
                        count: held,
                      })}
                    </p>
                    <label>
                      <input type="checkbox" name="documents" value={held} required />{" "}
                      {t("settings.plugins.documents.confirm")}
                    </label>
                    <button className="button" type="submit" name="operation" value="uninstall">
                      {t("settings.plugins.remove")}
                    </button>
                  </form>
                ) : null}
                {demo && plugin.state === "uninstalled_retained" ? (
                  <SalutiButton t={t} label="restore" />
                ) : null}
                {plugin.plugin_id === VENDITE_ID && plugin.state === "uninstalled_retained" ? (
                  <form className="form form--inline" action={submitPluginAction}>
                    <input type="hidden" name="operation" value="vendite" />
                    <button type="submit" className="button">
                      {t("settings.plugins.vendite.restore")}
                    </button>
                  </form>
                ) : null}
                {imports?.has(plugin.plugin_id) && plugin.privatePackage?.imports ? (
                  <PluginImportForm
                    locale={locale}
                    pluginId={plugin.plugin_id}
                    kinds={plugin.privatePackage.imports}
                    past={(imports.get(plugin.plugin_id) ?? []).map((row) => ({
                      ...row,
                      importedAt: time.format(row.importedAt),
                    }))}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
