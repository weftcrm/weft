// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { SiteKeyChange, SiteKeyView } from "@weft/core";
import { useId, useRef, useState, useTransition } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { Icon } from "../../ui/icon";
import { FormError } from "../../ui/input";

export type SiteKeyAnswer = {
  /** A new key, for the only time that somebody can read it. */
  readonly key?: string | null;
  readonly error?: "changed" | "denied" | "failed";
};

export function SiteKeyForm({
  locale,
  view,
  action,
}: {
  locale: Locale;
  view: SiteKeyView;
  action: (site: string, seen: string | null, change: SiteKeyChange) => Promise<SiteKeyAnswer>;
}) {
  const t = translator(locale);
  const id = useId();
  const { key } = view;
  const [busy, start] = useTransition();
  const [shown, setShown] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const [error, setError] = useState<SiteKeyAnswer["error"]>();
  const [saved, setSaved] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const change = (what: SiteKeyChange) =>
    start(async () => {
      setSaved(false);
      const answer = await action(view.id, key?.id ?? null, what);
      setError(answer.error);
      if (answer.error) return;
      setSaved(what.op !== "new");
      if (answer.key) {
        setShown(answer.key);
        setCopied(null);
        requestAnimationFrame(() => field.current?.focus());
      }
    });
  return (
    <div className="form site-key">
      {shown ? (
        <div className="site-key__new" role="status">
          <label className="field__label" htmlFor={`${id}key`}>
            {t("settings.key.new")}
          </label>
          <div className="site-key__row">
            <input
              id={`${id}key`}
              ref={field}
              className="field__input"
              readOnly
              value={shown}
              aria-describedby={`${id}once`}
              onFocus={(event) => event.target.select()}
            />
            <button
              type="button"
              className="button"
              onClick={() => {
                const { clipboard } = navigator;
                if (!clipboard?.writeText) setCopied(false);
                else
                  clipboard.writeText(shown).then(
                    () => setCopied(true),
                    () => setCopied(false),
                  );
              }}
            >
              <Icon name={copied ? "check" : "files"} size={15} />
              {t(copied ? "settings.key.copied" : "settings.key.copy")}
            </button>
          </div>
          <p className="field__hint" id={`${id}once`}>
            {t(copied === false ? "settings.key.copyFailed" : "settings.key.once")}
          </p>
        </div>
      ) : null}
      <form
        className="form form--inline"
        onSubmit={(event) => {
          event.preventDefault();
          const grace = Number(new FormData(event.currentTarget).get("grace") ?? 0);
          change({ op: "new", grace });
        }}
      >
        {key?.active ? (
          <div className="field">
            <label className="field__label" htmlFor={`${id}grace`}>
              {t("settings.key.grace")}
            </label>
            <select id={`${id}grace`} name="grace" className="field__input" defaultValue="0">
              <option value="0">{t("settings.key.grace.0")}</option>
              <option value="1">{t("settings.key.grace.1")}</option>
              <option value="24">{t("settings.key.grace.24")}</option>
            </select>
          </div>
        ) : null}
        <button
          type="submit"
          className={key ? "button" : "button button--primary"}
          disabled={busy}
          aria-busy={busy}
        >
          {t(key ? "settings.key.replace" : "settings.key.make")}
        </button>
      </form>
      {key ? (
        <>
          <form
            className="form form--inline"
            key={key.agent}
            onSubmit={(event) => {
              event.preventDefault();
              const agent = String(new FormData(event.currentTarget).get("agent"));
              change({ op: "agent", agent: agent || null });
            }}
          >
            <div className="field">
              <label className="field__label" htmlFor={`${id}agent`}>
                {t("settings.key.agent")}
              </label>
              <select
                id={`${id}agent`}
                name="agent"
                className="field__input"
                defaultValue={
                  view.people.some((one) => one.id === key.agent) ? (key.agent ?? "") : ""
                }
                aria-describedby={`${id}agent-hint`}
              >
                <option value="">{t("settings.key.agent.none")}</option>
                {view.people.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.name ?? t("settings.hours.hidden")}
                  </option>
                ))}
              </select>
            </div>
            <button type="submit" className="button" disabled={busy}>
              {t("settings.key.agent.save")}
            </button>
          </form>
          <p className="field__hint" id={`${id}agent-hint`}>
            {t("settings.key.agent.hint")}
          </p>
          <div className="site-key__switch">
            <button
              type="button"
              className="button"
              disabled={busy}
              aria-describedby={`${id}switch`}
              onClick={() => change({ op: key.active ? "off" : "on" })}
            >
              {t(key.active ? "settings.key.stop" : "settings.key.start")}
            </button>
            <p className="field__hint" id={`${id}switch`}>
              {t(key.active ? "settings.key.stop.hint" : "settings.key.start.hint")}
            </p>
          </div>
        </>
      ) : null}
      <FormError text={error && t(`settings.key.error.${error}`)} />
      {saved ? (
        <p className="form__notice" role="status">
          {t("settings.key.saved")}
        </p>
      ) : null}
    </div>
  );
}
