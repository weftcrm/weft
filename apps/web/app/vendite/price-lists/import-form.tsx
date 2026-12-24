// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { PriceImportAnswer, PriceImportFinding, PriceImportGate } from "@weft/core";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../i18n/locale";
import { translator } from "../../../i18n/translate";
import { FormError } from "../../../ui/input";

type Explained = Extract<PriceImportAnswer, { findings: unknown }>;
type Failure = Exclude<PriceImportAnswer["status"], Explained["status"]> | "forbidden" | "lost";

/** 1, 2, 3 and 7 as "1–3, 7": a file of new prices says one thing about every row. */
function ranges(rows: readonly number[]): string {
  const parts: [number, number][] = [];
  for (const row of rows) {
    const last = parts.at(-1);
    if (last && last[1] === row - 1) last[1] = row;
    else parts.push([row, row]);
  }
  return parts.map(([from, to]) => (from === to ? `${from}` : `${from}–${to}`)).join(", ");
}

/** The three steps of the import of a settings file, for a file of prices. It never shows a value. */
export function PriceImportForm({
  locale,
  limits,
  regime,
}: {
  locale: Locale;
  limits: { kilobytes: number; rows: number };
  /** Why the tax regime lets no file in. Absent when it is ready. */
  regime?: Exclude<PriceImportGate, "catalog_off"> | undefined;
}) {
  const t = translator(locale);
  const router = useRouter();
  const id = useId();
  const [file, setFile] = useState<File | null>(null);
  const [explained, setExplained] = useState<Explained | null>(null);
  const [answer, setAnswer] = useState<{ status: Failure; rows?: number; line?: number } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const explanation = useRef<HTMLHeadingElement>(null);

  // The explanation replaces what the person was reading, so the focus goes to it.
  useEffect(() => {
    if (explained) explanation.current?.focus();
  }, [explained]);

  function restart() {
    setExplained(null);
    setAnswer(null);
  }

  async function send(digest?: string) {
    if (!file || busy) return;
    setBusy(true);
    setAnswer(null);
    if (digest === undefined) setExplained(null);
    try {
      const body = new FormData();
      body.set("file", file);
      if (digest !== undefined) body.set("digest", digest);
      const response = await fetch("/vendite/price-lists/import", {
        method: "POST",
        body,
        cache: "no-store",
        redirect: "error",
      });
      // Nobody knows whether a confirmation that failed on the server was saved.
      if (response.status >= 500 && digest !== undefined) throw new Error("lost");
      const result: PriceImportAnswer | { status: "forbidden" } =
        response.status === 403 ? { status: "forbidden" } : await response.json();
      if ("findings" in result) {
        setExplained(result);
        if (digest !== undefined) router.refresh();
        return;
      }
      setAnswer(result);
      // Nothing changed, so the person can confirm the same exam in a moment.
      if (result.status === "busy") return;
      setExplained(null);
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

  const status = answer?.status ?? regime;
  const done = status === "imported";
  const message =
    status &&
    t(`catalog.import.answer.${status}`, {
      rows: String(answer?.rows ?? ""),
      line: String(answer?.line ?? ""),
      limit: String(limits.rows),
    });
  const words = ({ field, code, rows }: PriceImportFinding) => {
    const name = t(`catalog.import.field.${field}`);
    const place =
      rows.length === 0
        ? name
        : rows.length === 1
          ? t("catalog.import.row", { field: name, row: String(rows[0]) })
          : t("catalog.import.rows", { field: name, rows: ranges(rows) });
    return code ? `${place}: ${t(`catalog.import.code.${code}`)}` : place;
  };

  return (
    <section className="price-import" aria-labelledby={`${id}heading`}>
      <h2 id={`${id}heading`} ref={heading} tabIndex={-1}>
        {t("catalog.import.heading")}
      </h2>
      <p>{t("catalog.import.intro")}</p>
      <p role="status" className={done ? "form__notice" : undefined}>
        {busy ? t("settings.plugins.import.working") : done ? message : null}
      </p>
      <FormError text={done ? undefined : message} />
      {status?.startsWith("regime_") ? (
        <p>
          <a href="/vendite/tax">
            {t(status === "regime_unverified" ? "catalog.tax.check" : "catalog.import.regime")}
          </a>
        </p>
      ) : null}
      {regime ? null : (
        <>
          <h3>{t("settings.plugins.import.step1")}</h3>
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            <label>
              {t("catalog.import.file", { limit: String(limits.kilobytes) })}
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
        </>
      )}
      {explained ? (
        <section aria-labelledby={`${id}explanation`}>
          <h3 id={`${id}explanation`} ref={explanation} tabIndex={-1}>
            {t("settings.plugins.import.step2")}
          </h3>
          <p>
            {explained.status === "already_imported"
              ? t("catalog.import.answer.already_imported")
              : t("catalog.import.count", { rows: String(explained.rows) })}
          </p>
          {(["refused", "new", "equal"] as const).map((list) =>
            explained.findings[list].length ? (
              <div key={list}>
                <h4>
                  {t(list === "equal" ? "catalog.import.equal" : `settings.plugins.import.${list}`)}
                </h4>
                <ul>
                  {explained.findings[list].map((finding) => (
                    <li key={`${finding.field} ${finding.code}`}>{words(finding)}</li>
                  ))}
                </ul>
              </div>
            ) : null,
          )}
          {explained.status === "refused" ? <p>{t("settings.plugins.import.refusedAll")}</p> : null}
          {explained.status === "examined" ? (
            <>
              <h3>{t("settings.plugins.import.step3")}</h3>
              <div className="form form--inline">
                <button
                  type="button"
                  className="button button--primary"
                  aria-disabled={busy}
                  onClick={() => void send(explained.digest)}
                >
                  {t("catalog.import.confirm")}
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
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
