// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { ImportAnswer, ImportFinding, PluginInstallation } from "@weft/core";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { FormError } from "../../ui/input";

type Kind = NonNullable<NonNullable<PluginInstallation["privatePackage"]>["imports"]>[number];
type Explained = Extract<ImportAnswer, { findings: unknown }>;
type Failure = Exclude<ImportAnswer["status"], "examined" | "refused"> | "forbidden" | "lost";

/** The three steps of an import: exam, explanation, confirmation. It never shows the file. */
export function PluginImportForm({
  locale,
  pluginId,
  kinds,
  past,
}: {
  locale: Locale;
  pluginId: string;
  kinds: readonly Kind[];
  past: readonly { kind: string; version: number; person: string | null; importedAt: string }[];
}) {
  const t = translator(locale);
  const router = useRouter();
  const id = useId();
  const [chosen, setChosen] = useState(kinds[0]?.id);
  const [file, setFile] = useState<File | null>(null);
  const [explained, setExplained] = useState<Explained | null>(null);
  const [answer, setAnswer] = useState<{
    status: Failure;
    version?: number;
    line?: number;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const explanation = useRef<HTMLHeadingElement>(null);
  const kind = kinds.find((entry) => entry.id === chosen) ?? kinds[0];

  // The explanation replaces what the person was reading, so the focus goes to it.
  useEffect(() => {
    if (explained) explanation.current?.focus();
  }, [explained]);
  if (!kind) return null;

  function restart() {
    setExplained(null);
    setAnswer(null);
  }

  async function send(digest?: string) {
    if (!file || !kind || busy) return;
    setBusy(true);
    setAnswer(null);
    if (digest === undefined) setExplained(null);
    try {
      const body = new FormData();
      body.set("plugin", pluginId);
      body.set("kind", kind.id);
      body.set("file", file);
      if (digest !== undefined) body.set("digest", digest);
      const response = await fetch("/settings/plugins/import", {
        method: "POST",
        body,
        cache: "no-store",
        redirect: "error",
      });
      // Nobody knows whether a confirmation that failed on the server was saved.
      if (response.status >= 500 && digest !== undefined) throw new Error("lost");
      const result: ImportAnswer | { status: "forbidden" } =
        response.status === 403 ? { status: "forbidden" } : await response.json();
      if (result.status === "examined" || result.status === "refused") {
        setExplained(result);
        return;
      }
      setExplained(null);
      setAnswer(result);
      // The confirmation button goes away, and the focus must not go with it.
      if (digest !== undefined) heading.current?.focus();
      if (result.status === "imported") router.refresh();
    } catch {
      // A browser does not send a file that changed on the disk after the person chose it.
      const changed = await file.arrayBuffer().then(
        () => false,
        () => true,
      );
      if (changed) setExplained(null);
      setAnswer({ status: changed ? "exam_again" : digest === undefined ? "unavailable" : "lost" });
    } finally {
      setBusy(false);
    }
  }

  const done = answer?.status === "imported" || answer?.status === "already_imported";
  const message = answer
    ? t(`settings.plugins.import.answer.${answer.status}`, {
        version: String(answer.version ?? ""),
        line: String(answer.line ?? ""),
      })
    : undefined;
  const words = ({ field, line, code }: ImportFinding) => {
    const name = field && kind.fields[field]?.[locale];
    const place = !line
      ? name
      : name
        ? t("settings.plugins.import.finding", { field: name, line: String(line) })
        : t("settings.plugins.import.line", { line: String(line) });
    const reason = code && kind.refusals[code]?.[locale];
    return place && reason ? `${place}: ${reason}` : (place ?? reason);
  };

  return (
    <section aria-labelledby={`${id}heading`}>
      <h5 id={`${id}heading`} ref={heading} tabIndex={-1}>
        {t("settings.plugins.import.heading")}
      </h5>
      <p role="status" className={done ? "form__notice" : undefined}>
        {busy ? t("settings.plugins.import.working") : done ? message : null}
      </p>
      <FormError text={done ? undefined : message} />
      <h6>{t("settings.plugins.import.step1")}</h6>
      {kinds.length > 1 ? null : <p>{kind.title[locale]}</p>}
      <form
        className="form form--inline"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        {kinds.length > 1 ? (
          <label>
            {t("settings.plugins.import.kind")}
            <select
              className="field__input"
              value={kind.id}
              disabled={busy}
              onChange={(event) => {
                setChosen(event.target.value);
                restart();
              }}
            >
              {kinds.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.title[locale]}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <label>
          {t("settings.plugins.import.file", { limit: String(kind.maxBytes / 1024) })}
          <input
            className="field__input"
            type="file"
            accept=".json,application/json"
            required
            disabled={busy}
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null);
              restart();
            }}
          />
        </label>
        <button type="submit" className="button" aria-disabled={busy}>
          {t("settings.plugins.import.exam")}
        </button>
      </form>
      {explained ? (
        <section className="room__section" aria-labelledby={`${id}explanation`}>
          <h6 id={`${id}explanation`} ref={explanation} tabIndex={-1}>
            {t("settings.plugins.import.step2")}
          </h6>
          <p>
            {t("settings.plugins.import.version", {
              kind: kind.title[locale],
              version: String(explained.version),
            })}{" "}
            {t(`settings.plugins.import.${kind.versions ? "keeps" : "replaces"}`)}
          </p>
          {(["new", "changed", "refused"] as const).map((list) =>
            explained.findings[list].length ? (
              <div key={list}>
                <p>
                  <strong>{t(`settings.plugins.import.${list}`)}</strong>
                </p>
                <ul>
                  {explained.findings[list].map((finding) => (
                    <li key={JSON.stringify(finding)}>{words(finding)}</li>
                  ))}
                </ul>
              </div>
            ) : null,
          )}
          {explained.status === "refused" ? (
            <p>{t("settings.plugins.import.refusedAll")}</p>
          ) : (
            <>
              {explained.findings.new.length + explained.findings.changed.length ? null : (
                <p>{t("settings.plugins.import.same")}</p>
              )}
              <h6>{t("settings.plugins.import.step3")}</h6>
              <div className="form form--inline">
                <button
                  type="button"
                  className="button button--primary"
                  aria-disabled={busy}
                  onClick={() => void send(explained.digest)}
                >
                  {t("settings.plugins.import.confirm", { version: String(explained.version) })}
                </button>
                <button
                  type="button"
                  className="button"
                  aria-disabled={busy}
                  onClick={() => {
                    if (busy) return;
                    restart();
                    heading.current?.focus();
                  }}
                >
                  {t("settings.plugins.import.cancel")}
                </button>
              </div>
            </>
          )}
        </section>
      ) : null}
      {past.length ? (
        <>
          <h6>{t("settings.plugins.import.history")}</h6>
          <ul>
            {past.map((row) => (
              <li key={`${row.kind} ${row.version} ${row.importedAt}`}>
                {t("settings.plugins.import.row", {
                  kind: kinds.find((entry) => entry.id === row.kind)?.title[locale] ?? row.kind,
                  version: String(row.version),
                  person: row.person ?? t("settings.plugins.import.someone"),
                  date: row.importedAt,
                })}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
