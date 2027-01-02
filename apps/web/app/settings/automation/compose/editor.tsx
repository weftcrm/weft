// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type {
  AutomationComposer,
  AutomationDraft,
  ComposerAnswer,
  ComposerCommand,
  ComposerProblem,
} from "@weft/core";
import { useEffect, useRef, useState } from "react";
import type { Locale } from "../../../../i18n/locale";
import { translator } from "../../../../i18n/translate";
import { Icon } from "../../../../ui/icon";
import { choices, submitRule } from "./actions";
import { commands, start } from "./commands";

type Trial = Extract<ComposerAnswer, { proof: unknown }>;
type Option = { id: string; name: string };
type Field = Exclude<keyof AutomationDraft, "stream">;
const route = "/settings/automation/compose";
const keys = ["name", "source", "recipient", "label", "fieldId", "text", "time"] as const;

export function Editor({
  initial,
  locale,
  storageKey,
}: {
  initial: AutomationComposer;
  locale: Locale;
  storageKey: string;
}) {
  const t = translator(locale);
  const rule = initial.rule;
  const [view, setView] = useState(initial);
  const [d, setDraft] = useState(() => start(initial));
  const [trial, setTrial] = useState<Trial | null>(null);
  const [error, setError] = useState<ComposerProblem | "noMatches" | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [recovered, setRecovered] = useState(false);
  const [storage, setStorage] = useState(true);
  const [search, setSearch] = useState("");
  const [stale, setStale] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const key = `weft.rule.${storageKey}`;
  const revision = rule?.revision;
  const persist = (next: AutomationDraft | null) => {
    try {
      if (next) sessionStorage.setItem(key, JSON.stringify({ revision, draft: next }));
      else sessionStorage.removeItem(key);
    } catch {
      setStorage(false);
    }
  };

  useEffect(() => {
    let open = true;
    const restore = async () => {
      try {
        const raw = sessionStorage.getItem(key);
        if (!raw) return;
        const saved = JSON.parse(raw);
        const draft: AutomationDraft = saved.draft;
        if (!draft || !Object.keys(start(initial)).every((k) => typeof saved.draft[k] === "string"))
          return;
        setRecovered(true);
        setDraft(draft);
        if (saved.revision !== revision) {
          setStale(true);
          setError("stale");
          return;
        }
        try {
          const fresh = await choices({
            id: rule?.id,
            stream: draft.stream,
            source: draft.source || undefined,
            contactId: draft.contactId || undefined,
          });
          if (open && fresh) setView(fresh);
        } catch {
          if (open) setError("server");
        }
      } catch {
        setStorage(false);
      } finally {
        if (open) setReady(true);
      }
    };
    void restore();
    return () => {
      open = false;
    };
  }, [key, revision, rule?.id, initial]);

  function update(patch: Partial<AutomationDraft>) {
    // A recovered conflict belongs to the revision saved in this tab.
    // Never rebase it by typing into a newer page after another reload.
    if (stale) return;
    const next = { ...d, ...patch };
    setError(null);
    setTrial(null);
    setDraft(next);
    persist(next);
  }
  function problem(code: ComposerProblem | "noMatches") {
    setError(code);
    setTrial(null);
    if (code === "stale") setStale(true);
    requestAnimationFrame(() => {
      const target =
        form.current?.querySelector<HTMLElement>('[aria-invalid="true"]:enabled') ??
        document.getElementById("rule-error");
      target?.focus();
    });
  }

  async function selectSource(stream: AutomationDraft["stream"], id?: string, query?: string) {
    if (stale) return;
    const origin = document.activeElement;
    setBusy(true);
    setTrial(null);
    try {
      const next = await choices({
        id: rule?.id,
        stream,
        contactId: stream === "contact" ? id : undefined,
        source: stream === "record" ? id : undefined,
        search: query,
      });
      if (!next) return problem("access");
      if (next.rule?.revision !== revision) return problem("stale");
      if (query !== undefined) {
        if (!next.contacts.length) return problem("noMatches");
        setSearch("");
      }
      setView(next);
      setError(null);
      if (origin instanceof HTMLElement) requestAnimationFrame(() => origin.focus());
      const same =
        d.stream === stream &&
        d.contactId === (next.contactId ?? "") &&
        d.source === (next.source ?? "");
      const keep = next.effects.some((e) => e.id === d.effect);
      if (!same)
        update({
          stream,
          contactId: next.contactId ?? "",
          source: next.source ?? "",
          effect: keep ? d.effect : start(next).effect,
          recipient: next.people.some((x) => x.id === d.recipient) ? d.recipient : "",
          ...(!keep ? { fieldId: "", time: "", text: "" } : {}),
        });
    } catch {
      problem("server");
    } finally {
      setBusy(false);
    }
  }
  const contact = view.contacts.find((x) => x.id === d.contactId);
  const source = view.sources.find((x) => x.id === d.source);
  const effect = view.effects.find((x) => x.id === d.effect);
  const kind = effect?.kind;
  const field = view.fields.find((x) => x.id === d.fieldId);
  const task = kind === "task";
  const record = d.stream === "record";
  const plugin = kind === "plugin";
  const trigger = effect?.trigger ?? (record ? "recordSaved" : "status");
  const schedule = trigger === "daily" || trigger === "interval";
  const person = view.people.find((x) => x.id === d.recipient && (task ? x.task : x.notice));
  const named = task || plugin;
  const changed = keys.filter((k) => initial.initial && initial.initial[k] !== d[k]);
  const allowed: readonly string[] = commands(rule, changed.length > 0, !!trial, stale);
  const target = error === "plugin" ? "effect" : error;
  const options = view.effects.filter((e) => e.trigger === trigger);
  const sources = view.sources.map((x) => ({
    id: x.id,
    name: t("composer.version", { version: x.version, name: x.name, site: x.site }),
  }));
  const people = view.people.filter((x) => (task ? x.task : x.notice));
  const effects = options.map((x) => ({
    id: x.id,
    name:
      t(`automation.effect.${x.kind === "record" ? "notify" : x.kind}`) +
      (x.title?.[locale] ? ` · ${x.title[locale]}` : ""),
  }));
  const triggers = [...new Set(view.effects.map((x) => x.trigger))];
  if (!record && view.sources.length) triggers.push("recordSaved");
  if (record && view.contacts.length) triggers.push("status");
  const label = (k: Field) =>
    k === "label" && plugin
      ? t("composer.pluginLabel")
      : k === "recipient" && task
        ? t("composer.assignee")
        : k === "time" && schedule
          ? t("composer.utc")
          : t(`composer.${k}`);
  const display = (k: Field, value: string) => {
    const list =
      k === "fieldId"
        ? view.fields
        : k === "source"
          ? sources
          : k === "recipient"
            ? view.people
            : null;
    if (list) return list.find((x) => x.id === value)?.name ?? t("composer.removed");
    if (k === "text" && field?.type === "boolean")
      return t(value === "true" ? "composer.yes" : "composer.no");
    if (k === "time" && value.includes("T")) {
      const wall = new Date(`${value}Z`);
      if (Number.isFinite(wall.valueOf()))
        return new Intl.DateTimeFormat(locale === "it" ? "it-IT" : "en-GB", {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: "UTC",
        }).format(wall);
    }
    if (k === "text" && !value) return t("composer.empty");
    return value;
  };
  const describe = (k: Field) => ({
    id: `rule-${k}`,
    name: k,
    "aria-label": label(k),
    "aria-invalid": target === k || undefined,
    "aria-describedby": target === k ? "rule-error" : undefined,
  });
  const note = (k: Field) =>
    error && error !== "noMatches" && target === k ? (
      <span className="composer__error">{t(`composer.error.${error}`)}</span>
    ) : null;
  function piece(
    k: Field | "trigger",
    items: Option[],
    selected: string,
    onChange: (value: string) => void,
    fixed = false,
  ) {
    const shown = items.find((x) => x.id === selected)?.name;
    return (
      <span className="composer__piece">
        <span className="composer__choice">
          <span aria-hidden="true">
            {shown ?? t("composer.select")}
            {!fixed && !stale && <Icon name="chevron-down" size={15} />}
          </span>
          <select
            {...(k === "trigger" ? { "aria-label": t("composer.trigger") } : describe(k))}
            value={shown === undefined ? "" : selected}
            disabled={fixed || stale}
            onChange={(e) => onChange(e.target.value)}
          >
            {!shown && (
              <option value="" disabled>
                {t("composer.select")}
              </option>
            )}
            {items.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </span>
        {k !== "trigger" && note(k)}
      </span>
    );
  }
  function input(k: "name" | "label" | "time" | "text", type = "text") {
    return (
      <label className="field">
        <span className="field__label">{label(k)}</span>
        <input
          className="field__input"
          type={type}
          {...describe(k)}
          value={d[k]}
          readOnly={stale || (!!rule && schedule && k === "time")}
          onBlur={() => {
            if (!d[k].trim() && k !== "text" && !error) setError(k);
          }}
          onChange={(e) => update({ [k]: e.target.value })}
        />
        {note(k)}
      </label>
    );
  }

  async function submit(op: ComposerCommand["op"]) {
    if (busy || !ready || !allowed.includes(op)) return;
    if (!d.name.trim()) return problem("name");
    if (!effect) return problem(d.effect.length === 64 ? "plugin" : "effect");
    if (!record && !contact) return problem("contactId");
    if (record && !source) return problem("source");
    if ((task || kind === "notify" || record) && !people.some((p) => p.id === d.recipient))
      return problem("recipient");
    if (named && !d.label.trim()) return problem("label");
    if ((task || trigger === "daily") && !d.time) return problem("time");
    if (kind === "field" && !field) return problem("fieldId");
    const number = field?.type === "integer" || field?.type === "number";
    const draft = {
      ...d,
      label: named || d.label ? d.label : d.name,
      text: number && locale === "it" ? d.text.replace(",", ".") : d.text,
    };
    setBusy(true);
    setError(null);
    try {
      const result = await submitRule({
        op,
        draft,
        ...(rule ? { id: rule.id, revision: rule.revision } : {}),
        ...(trial ? { proof: trial.proof } : {}),
      });
      if ("error" in result) return problem(result.error);
      if ("proof" in result) {
        setTrial(result);
        setView(result.view);
        requestAnimationFrame(() => document.getElementById("trial-result")?.focus());
      } else {
        persist(null);
        window.location.assign(`${route}?id=${result.saved}&done=${op}`);
      }
    } catch {
      problem("server");
    } finally {
      setBusy(false);
    }
  }
  const recipient = person?.name ?? "";
  const incomplete = task
    ? !person || !d.label || !d.time
    : kind === "field"
      ? !field || (!d.text && field.type !== "string")
      : plugin
        ? !d.label
        : !person;
  const story = incomplete
    ? t("composer.complete")
    : task
      ? t("composer.taskResult", { name: recipient })
      : kind === "field"
        ? t("composer.fieldResult", {
            field: field?.name ?? t("composer.fieldId"),
            value: display("text", d.text),
          })
        : plugin
          ? t("composer.pluginResult", { value: display("text", d.text) })
          : t("composer.noticeResult", { name: recipient });
  const status = contact?.status;
  const owner = rule
    ? rule.service
      ? t("automation.service")
      : (rule.author ?? t("composer.removed"))
    : view.owner;
  const values =
    field?.type === "boolean"
      ? [
          { id: "true", name: t("composer.yes") },
          { id: "false", name: t("composer.no") },
        ]
      : field?.choices?.map((name) => ({ id: name, name }));
  const caption = record ? source?.name : contact?.name;
  const submitOp = allowed.includes("edit")
    ? "edit"
    : allowed.includes("activate")
      ? "activate"
      : null;
  return (
    <form
      className="composer"
      ref={form}
      autoComplete="off"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        void submit("try");
      }}
    >
      <fieldset disabled={busy || !ready}>
        <legend className="visually-hidden">{t("composer.sentence")}</legend>
        {!storage && (
          <p role="alert" className="form__notice">
            {t("composer.storage")}
          </p>
        )}
        {recovered && (
          <div className="composer__row">
            <p role="status">{t("composer.keep")}</p>
            <button
              type="button"
              className="button"
              onClick={() => {
                persist(null);
                window.location.reload();
              }}
            >
              {t("composer.discard")}
            </button>
          </div>
        )}
        {error && (
          <div id="rule-error" tabIndex={-1} role="alert" className="form__error">
            {target && target in d ? (
              <a href={`#rule-${target}`}>
                {error === "noMatches" ? t("composer.noMatches") : t(`composer.error.${error}`)}
              </a>
            ) : error === "noMatches" ? (
              t("composer.noMatches")
            ) : (
              t(`composer.error.${error}`)
            )}
            {["access", "plugin", "fieldId", "source", "recipient", "server"].includes(error) && (
              <>
                {" "}
                <button type="button" className="button" onClick={() => window.location.reload()}>
                  {t("composer.retry")}
                </button>
              </>
            )}
            {error === "stale" && rule && (
              <>
                {" "}
                <a href={`${route}?id=${rule.id}`} target="_blank" rel="noopener noreferrer">
                  {t("composer.latest")}
                </a>
              </>
            )}
          </div>
        )}
        <div className="composer__split">
          <section className="composer__edit">
            <h2 className="eyebrow">{t("composer.sentence")}</h2>
            {input("name")}
            {!view.contacts.length && !view.sources.length ? (
              <p>{t("composer.noSources")}</p>
            ) : (
              <>
                <div className="composer__sentence">
                  {!schedule && t("composer.when")}{" "}
                  {piece(
                    "trigger",
                    triggers.map((id) => ({ id, name: t(`composer.${id}`) })),
                    trigger,
                    (value) => {
                      if ((value === "recordSaved") !== record)
                        void selectSource(record ? "contact" : "record");
                      else
                        update({
                          effect: view.effects.find((e) => e.trigger === value)?.id ?? "",
                          recipient: "",
                          fieldId: "",
                          text: "",
                          time: "",
                        });
                    },
                    !!rule,
                  )}
                  {schedule && (
                    <>
                      {" "}
                      {trigger === "daily" && <strong>{d.time} UTC</strong>} {t("composer.for")}
                    </>
                  )}{" "}
                  {record
                    ? piece(
                        "source",
                        sources,
                        d.source,
                        (id) => void selectSource("record", id),
                        !!rule && !rule.paused,
                      )
                    : piece(
                        "contactId",
                        view.contacts.map((c) => ({
                          id: c.id,
                          name: [c.name, c.site].filter(Boolean).join(" · "),
                        })),
                        d.contactId,
                        (id) => void selectSource("contact", id),
                        !!rule,
                      )}
                  {", "}
                  {piece(
                    "effect",
                    effects,
                    d.effect,
                    (effect) =>
                      update({ effect, recipient: "", text: "", fieldId: "", time: "", label: "" }),
                    !!rule,
                  )}
                  {kind === "field" ? (
                    <>
                      {" "}
                      {piece("fieldId", view.fields, d.fieldId, (fieldId) =>
                        update({ fieldId, text: "" }),
                      )}{" "}
                      {values && (
                        <>
                          {t("composer.with")}{" "}
                          {piece("text", values, d.text, (text) => update({ text }))}
                        </>
                      )}
                    </>
                  ) : plugin ? null : (
                    <>
                      {" "}
                      {t(task ? "composer.for" : "composer.to")}{" "}
                      {piece("recipient", people, d.recipient, (recipient) =>
                        update({ recipient }),
                      )}
                    </>
                  )}
                  .
                </div>
                {!effect && <p role="status">{t("composer.none")}</p>}
                {named && input("label")}
                {(task || trigger === "daily") && input("time", task ? "datetime-local" : "time")}
                {(plugin || (kind === "field" && !values)) && input("text")}
              </>
            )}
            {!rule && !record && !stale && (
              <details>
                <summary>{t("composer.search")}</summary>
                <div className="composer__row">
                  <input
                    type="search"
                    aria-label={t("composer.search")}
                    value={search}
                    className="field__input"
                    onChange={(e) => setSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void selectSource("contact", undefined, search);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="button"
                    onClick={() => void selectSource("contact", undefined, search)}
                  >
                    {t("composer.find")}
                  </button>
                </div>
              </details>
            )}
            <p className="composer__hint">
              <Icon name="person" size={16} /> {t("composer.owner")} · <strong>{owner}</strong>
            </p>
          </section>
          <section className="composer__scene" aria-labelledby="trial-result">
            <div className="composer__row">
              <h2 id="trial-result" tabIndex={-1} className="eyebrow">
                {t(trial ? "composer.tested" : "composer.preview")}
              </h2>
              <span className={`badge ${trial ? "badge--green" : "badge--blue"}`}>
                {t(trial ? "composer.success" : "composer.example")}
              </span>
            </div>
            {effect && caption && (
              <div className="composer__card">
                <div className="composer__person">
                  <span className="composer__symbol" aria-hidden="true">
                    {record ? (
                      <Icon name="grid" />
                    ) : (
                      caption
                        .split(/\s+/)
                        .slice(0, 2)
                        .map((s) => s[0])
                        .join("")
                    )}
                  </span>
                  <div>
                    <strong>{caption}</strong>
                    <small>{record ? source?.site : contact?.site}</small>
                  </div>
                  {status && (status.label || status.ready) && (
                    <span className="badge badge--blue">
                      {status.label ?? (status.ready && t(`contacts.status.ready.${status.ready}`))}
                    </span>
                  )}
                </div>
                {record && trial && (
                  <p className="composer__sample">{trial.sample ?? t("composer.noSample")}</p>
                )}
                <div className={`composer__story${trial ? " composer__story--ok" : ""}`}>
                  <Icon
                    name={
                      trial
                        ? "check-circle"
                        : task
                          ? "tickbox"
                          : plugin
                            ? "package"
                            : kind === "field"
                              ? "pencil"
                              : "bell"
                    }
                  />
                  <div>
                    {named && d.label && <strong>{d.label}</strong>}
                    <p>{story}</p>
                  </div>
                </div>
                {task && d.time && (
                  <div className="composer__row">
                    <span>{label("time")}</span>
                    <strong>
                      {display("time", d.time)} {contact?.zone}
                    </strong>
                  </div>
                )}
              </div>
            )}
            {record && <p className="composer__hint">{t("composer.recordHelp")}</p>}
            {rule && (
              <>
                <p className="composer__hint">{t("composer.pending")}</p>
                <p className="composer__hint">
                  {t(rule.paused ? "composer.paused" : "composer.active")}
                </p>
                {rule.service && <p className="composer__warn">{t("composer.service")}</p>}
                {rule.hold && <p className="composer__warn">{t(`automation.hold.${rule.hold}`)}</p>}
                {rule.blocked && <p className="composer__warn">{t("composer.blocked")}</p>}
                {rule.paused && (!rule.mine || rule.blocked) && (
                  <p className="composer__hint">{t("composer.resume")}</p>
                )}
              </>
            )}
            {changed.length > 0 && initial.initial && (
              <section>
                <h3 className="eyebrow">{t("composer.changes")}</h3>
                <dl>
                  {changed.map((k) => (
                    <div key={k}>
                      <dt>{label(k)}</dt>
                      <dd>
                        {t("composer.before")} · {display(k, initial.initial?.[k] ?? "")}
                      </dd>
                      <dd>
                        {t("composer.after")} · {display(k, d[k])}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}
          </section>
        </div>
        <div className="composer__foot">
          <p className="composer__hint" role="status">
            <Icon name="lock" size={16} />
            {t(busy ? "composer.loading" : trial ? "composer.noChange" : "composer.noWrite")}
          </p>
          {allowed.includes("create") && (
            <button type="button" className="button" onClick={() => void submit("create")}>
              {t("composer.create")}
            </button>
          )}
          {allowed.includes("try") && (
            <button type="submit" className={submitOp ? "button" : "button button--primary"}>
              <Icon name="eye" size={16} />
              {t("composer.try")}
            </button>
          )}
          {submitOp && (
            <button
              type="button"
              className="button button--primary"
              onClick={() => void submit(submitOp)}
            >
              <Icon name="check" size={16} />
              {t(`composer.${submitOp}`)}
            </button>
          )}
        </div>
      </fieldset>
    </form>
  );
}
