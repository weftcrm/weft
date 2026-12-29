// SPDX-License-Identifier: AGPL-3.0-only
import { resolve } from "node:path";
import {
  listedOfficialPlugins,
  listPluginImports,
  listPluginIntegrityFailures,
  listPlugins,
  type PersonActor,
  PLUGIN_ANSWERS,
  type PluginImport,
  type PluginInstallation,
  personalDocumentCounts,
  pluginsWithUnreadableScreens,
  pluginToolSettings,
  salesOptions,
} from "@weft/core";
import { type BarrierCode, targetBarrierStatus } from "@weft/core/plugin-barrier";
import {
  checkManifest,
  formatManifestIssue,
  isManifestErrorCode,
  PLUGIN_WORKS,
  type PluginWork,
} from "@weft/plugin-manifest";
import type { Locale } from "../../i18n/locale";
import type { Translate } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool, pluginHostPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { Icon, type IconName } from "../../ui/icon";
import { FormError } from "../../ui/input";
import { PluginImportForm } from "./plugin-import-form";
import {
  barrierMessageKey,
  dataSentences,
  officialText,
  type PluginFault,
  type PluginWords,
  pluginFaults,
  pluginWords,
} from "./plugin-words";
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

const WORK_ICONS: Record<PluginWork, IconName> = {
  reply: "message",
  sell: "deal",
  after_sales: "tool",
  organise: "calendar",
  assistant: "agent",
  other: "package",
};

const ADD_ID = "settings-plugins-add";

/** Installs a plugin of this release, or puts it back after a removal. */
function OfficialButton({
  id,
  label,
  describedBy,
}: {
  id: string;
  label: string;
  describedBy: string;
}) {
  return (
    <form action={submitPluginAction}>
      <input type="hidden" name="plugin" value={id} />
      <button
        type="submit"
        className="button"
        name="operation"
        value="official"
        aria-describedby={describedBy}
      >
        {label}
      </button>
    </form>
  );
}

type Reads = Awaited<ReturnType<typeof pluginToolSettings>>;

interface ItemProps {
  t: Translate;
  locale: Locale;
  time: Intl.DateTimeFormat;
  plugin: PluginInstallation;
  words: PluginWords;
  faults: readonly PluginFault[];
  /** What the assistant tools of this plugin may do. */
  reads: Reads;
  ambiguous: (read: Reads[number]) => boolean;
  option: Awaited<ReturnType<typeof salesOptions>>[number] | undefined;
  /** The names of the plugins that stop with this one. */
  dependants: readonly string[];
  /** How many documents of people it holds. */
  held: number;
  past: readonly PluginImport[] | undefined;
  /** The last answer was about something in its details. */
  opened: boolean;
}

function RemoveForm({
  t,
  plugin,
  held,
  describedBy,
}: Pick<ItemProps, "t" | "plugin" | "held"> & { describedBy: string }) {
  return (
    <form className="form" action={submitPluginAction}>
      <input type="hidden" name="plugin" value={plugin.plugin_id} />
      {held > 0 ? (
        <>
          <p>
            {t(`settings.plugins.documents.${held === 1 ? "one" : "many"}`, {
              count: held,
            })}
          </p>
          <label>
            <input type="checkbox" name="documents" value={held} required />{" "}
            {t("settings.plugins.documents.confirm")}
          </label>
        </>
      ) : null}
      <button
        className="button"
        type="submit"
        name="operation"
        value="uninstall"
        aria-describedby={describedBy}
      >
        {t("settings.plugins.remove")}
      </button>
    </form>
  );
}

function PluginItem({
  t,
  locale,
  time,
  plugin,
  words,
  faults,
  reads,
  ambiguous,
  option,
  dependants,
  held,
  past,
  opened,
}: ItemProps) {
  const { official, name, does } = words;
  const id = `plugin-${plugin.plugin_id}`;
  // The name of a plugin of somebody else never stands alone: it could be the name of an official one.
  const label = official ? id : `${id} ${id}-by`;
  const removed = plugin.state === "uninstalled_retained";
  const [fault] = faults;
  // A plugin of this release is put back from it. Any other needs its own file.
  const remedy =
    fault === undefined
      ? undefined
      : fault === "release" || (fault === "card" && official)
        ? "remove"
        : fault === "card" || fault === "screens"
          ? "file"
          : "check";
  const kinds = past && plugin.privatePackage?.imports;
  const checked = plugin.card && checkManifest(plugin.card);
  const details = [
    ["id", <code key="id">{plugin.plugin_id}</code>],
    [
      "version",
      t("settings.plugins.identity", { version: plugin.version, publisher: plugin.publisher }),
    ],
    [
      "origin",
      plugin.privatePackage
        ? t(`settings.plugins.private.badge.${plugin.privatePackage.review_mode}`, {
            key: plugin.privatePackage.publisher_key.slice(0, 16),
            digest: plugin.privatePackage.package_digest.slice(0, 16),
          })
        : t(`settings.plugins.detail.${official ? "official" : "manifest"}`),
    ],
    ["error", plugin.manifestIssue ? formatManifestIssue(plugin.manifestIssue, locale) : undefined],
    ["declares", checked?.ok ? checked.summary[locale] : undefined],
  ] as const;
  return (
    <li className="plugin-item" data-state={fault ? "fault" : plugin.state}>
      <span className="plugin-item__icon">
        <Icon name={fault ? "alert" : WORK_ICONS[words.work]} />
      </span>
      <div className="plugin-item__text">
        <div className="plugin-item__name">
          <h4 id={id}>
            {fault
              ? t(`settings.plugins.fault.${plugin.state === "disabled" ? "stopped" : "wrong"}`, {
                  name,
                })
              : name}
          </h4>
          {official ? null : (
            <span className="plugin-item__note" id={`${id}-by`}>
              {t("settings.plugins.by", { publisher: plugin.publisher })}
            </span>
          )}
        </div>
        {fault && plugin.state === "disabled" ? (
          <p className="plugin-item__does">
            {official
              ? officialText(t, official.folder, "stops")
              : t("settings.plugins.fault.unknown")}
          </p>
        ) : null}
        {faults.map((each) => (
          <p key={each}>{t(`settings.plugins.fault.${each}`)}</p>
        ))}
        {does ? <p className={fault ? undefined : "plugin-item__does"}>{does}</p> : null}
        {does ? null : <p className="plugin-item__note">{t("settings.plugins.unnamed")}</p>}
        <p className="plugin-item__note" data-plugin-data>
          {dataSentences(plugin.card, official, locale, t).join(" ")}
        </p>
        {dependants.length ? (
          <p className="form__notice" role="status">
            {t("settings.plugins.suspend", { plugins: dependants.join(", ") })}
          </p>
        ) : null}
        {removed && plugin.retain_until ? (
          <p>{t("settings.plugins.deadline", { date: time.format(plugin.retain_until) })}</p>
        ) : null}
        {removed && !official ? (
          <p>
            <a href={`#${ADD_ID}`}>{t("settings.plugins.restore.file")}</a>
          </p>
        ) : null}
      </div>
      <div className="plugin-item__actions">
        <span
          className={`badge badge--${fault ? "red" : plugin.state === "enabled" ? "green" : "gray"}`}
        >
          {t(`settings.plugins.state.${plugin.state}`)}
        </span>
        {remedy === "remove" ? (
          <RemoveForm t={t} plugin={plugin} held={held} describedBy={label} />
        ) : remedy === "file" ? (
          <a className="button button--primary" href={`#${ADD_ID}`} aria-describedby={label}>
            {t("settings.plugins.fault.again")}
          </a>
        ) : null}
        {removed ? (
          official ? (
            <OfficialButton
              id={plugin.plugin_id}
              label={t("settings.plugins.restore", { name })}
              describedBy={label}
            />
          ) : null
        ) : remedy === "remove" && plugin.state === "disabled" ? null : (
          <form action={submitPluginAction}>
            <input type="hidden" name="plugin" value={plugin.plugin_id} />
            <button
              className={remedy === "check" ? "button button--primary" : "button"}
              type="submit"
              name="operation"
              value={plugin.state === "disabled" ? "enable" : "disable"}
              aria-describedby={label}
            >
              {t(
                plugin.state !== "disabled"
                  ? "settings.plugins.disable"
                  : remedy === "check"
                    ? "settings.plugins.fault.check"
                    : "settings.plugins.enable",
              )}
            </button>
          </form>
        )}
      </div>
      <details className="plugin-item__more" open={reads.some(ambiguous) || opened || undefined}>
        <summary aria-describedby={label}>
          {t(`settings.plugins.more${removed ? ".removed" : kinds ? ".import" : ""}`)}
        </summary>
        {kinds ? (
          <PluginImportForm
            locale={locale}
            pluginId={plugin.plugin_id}
            kinds={kinds}
            past={past.map((row) => ({ ...row, importedAt: time.format(row.importedAt) }))}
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
        {reads.map((r) => {
          const write = r.op !== undefined && r.op !== "read";
          const kind = write ? "write" : "read";
          return (
            <form key={r.action} className="form" action={submitPluginAction}>
              {ambiguous(r) ? <FormError text={t("settings.plugins.read.ambiguous")} /> : null}
              <input type="hidden" name="plugin" value={plugin.plugin_id} />
              <input type="hidden" name="installation" value={r.installation} />
              <input type="hidden" name="digest" value={r.digest} />
              <input type="hidden" name="action" value={r.action} />
              <p>
                {write
                  ? t("settings.plugins.write.scope", {
                      op: r.op ?? "",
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
                value={`${kind}-${r.enabled ? "off" : "on"}`}
              >
                {t(`settings.plugins.${kind}.${r.enabled ? "off" : "on"}`, {
                  name: `plugin_${r.action.replaceAll(".", "_")}`,
                })}
              </button>
            </form>
          );
        })}
        <dl>
          {details.map(([key, value]) =>
            value === undefined ? null : (
              <div key={key}>
                <dt>{t(`settings.plugins.detail.${key}`)}</dt>
                <dd>{value}</dd>
              </div>
            ),
          )}
        </dl>
        {plugin.privatePackage?.previousVersion && !removed ? (
          <form className="form" action={submitPluginAction}>
            <input type="hidden" name="plugin" value={plugin.plugin_id} />
            <input type="hidden" name="digest" value={plugin.privatePackage.package_digest} />
            {/* Needed only when the previous package erases less. */}
            <label>
              <input type="checkbox" name="erasure" value="yes" />{" "}
              {t("settings.plugins.private.erasureAccept")}
            </label>
            <button type="submit" className="button" name="operation" value="restoreVersion">
              {t("settings.plugins.private.rollback", {
                version: plugin.privatePackage.previousVersion,
              })}
            </button>
          </form>
        ) : null}
        {removed || remedy === "remove" ? null : (
          <RemoveForm t={t} plugin={plugin} held={held} describedBy={label} />
        )}
      </details>
    </li>
  );
}

const ERRORS = [
  "read_owner_required",
  "barrier",
  "bound",
  "documents",
  "incompatible",
  "manifest",
  "unavailable",
] as const;
const DONE = [
  "bound",
  "installed",
  "upgraded",
  "enabled",
  "disabled",
  "restored",
  "uninstalled",
  "unchanged",
];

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
  opened,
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
  /** The plugin whose details stay open after an action in them. */
  opened?: unknown;
}) {
  const feedback = [...PLUGIN_ANSWERS, ...ERRORS].find((code) => code === answer);
  const time = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  const enabled = plugins.filter((p) => p.state === "enabled");
  const active = new Set(enabled.map((p) => p.plugin_id));
  const tools = new Map<string, number>();
  const live = (read: Reads[number]) =>
    read.active !== false && read.enabled && active.has(read.plugin_id);
  const tool = (read: Reads[number]) => read.action.replaceAll(".", "_");
  for (const read of reads) if (live(read)) tools.set(tool(read), (tools.get(tool(read)) ?? 0) + 1);
  const words = new Map(plugins.map((p) => [p.plugin_id, pluginWords(p, locale, t)]));
  const items = plugins.flatMap((plugin) => {
    const own = words.get(plugin.plugin_id);
    if (!own) return [];
    const faults = pluginFaults(plugin, failures, screenless);
    const option = sales.find((row) => row.plugin === plugin.plugin_id);
    return {
      group: faults.length ? "fix" : own.work,
      name: own.name,
      item: (
        <PluginItem
          key={plugin.plugin_id}
          t={t}
          locale={locale}
          time={time}
          plugin={plugin}
          words={own}
          faults={faults}
          reads={reads.filter((r) => r.plugin_id === plugin.plugin_id)}
          ambiguous={(read) => live(read) && (tools.get(tool(read)) ?? 0) > 1}
          option={option}
          dependants={(option?.dependants ?? []).map((id) => {
            const dependant = words.get(id);
            if (!dependant) return id;
            const { official, name, publisher } = dependant;
            return official ? name : `${name} (${publisher})`;
          })}
          held={documents.get(plugin.plugin_id) ?? 0}
          past={imports?.get(plugin.plugin_id)}
          opened={opened === plugin.plugin_id}
        />
      ),
    };
  });
  items.sort((a, b) => a.name.localeCompare(b.name, locale));
  const provided = new Set(
    enabled.flatMap(({ card }) => Object.keys(card?.providesCapabilities ?? {})),
  );
  const offers = listedOfficialPlugins().filter(
    ({ id, offered, needs = [] }) =>
      offered !== false && !words.has(id) && needs.every((capability) => provided.has(capability)),
  );
  return (
    <section className="room__section" aria-labelledby="settings-plugins">
      <h2 className="room__heading" id="settings-plugins">
        {t("settings.plugins.heading")}
      </h2>
      <div className="plugins__head">
        <p>
          {plugins.length
            ? t("settings.plugins.count", { on: enabled.length, total: plugins.length })
            : t("settings.plugins.none")}
        </p>
        <a className="button" href={`#${ADD_ID}`}>
          <Icon name="plus" />
          {t("settings.plugins.add")}
        </a>
      </div>
      {barrier === "barrier_ready" ? null : (
        <p className="room__text plugin-status" data-code={barrier}>
          {t(barrierMessageKey(barrier))}
        </p>
      )}
      {feedback === undefined ? null : DONE.includes(feedback) ? (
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
      {(["fix", ...PLUGIN_WORKS] as const).map((group) => {
        const own = items.filter((entry) => entry.group === group);
        return own.length === 0 ? null : (
          <section
            key={group}
            className={`plugins__group plugins__group--${group}`}
            aria-labelledby={`plugins-${group}`}
          >
            <h3 id={`plugins-${group}`}>
              {t(group === "fix" ? "settings.plugins.fix" : `settings.plugins.work.${group}`)}
            </h3>
            <ul>{own.map(({ item }) => item)}</ul>
          </section>
        );
      })}
      <section className="plugins__group" aria-labelledby={ADD_ID}>
        <h3 id={ADD_ID} tabIndex={-1}>
          {t("settings.plugins.add")}
        </h3>
        {offers.length === 0 ? null : (
          <ul>
            {offers.map(({ id, folder, work = "other" }) => {
              const name = officialText(t, folder, "name");
              return (
                <li key={id} className="plugin-item">
                  <span className="plugin-item__icon">
                    <Icon name={WORK_ICONS[work]} />
                  </span>
                  <div className="plugin-item__text">
                    <h4>{name}</h4>
                    <p className="plugin-item__does" id={`offer-${id}`}>
                      {officialText(t, folder, "does")}
                    </p>
                  </div>
                  <div className="plugin-item__actions">
                    <OfficialButton
                      id={id}
                      label={t("settings.plugins.add.name", { name })}
                      describedBy={`offer-${id}`}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <h4>{t("settings.plugins.add.file")}</h4>
        <PrivatePluginForm locale={locale} />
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
      </section>
    </section>
  );
}
