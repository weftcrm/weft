// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { AssistantAccess } from "../../ui/assistant-access";
import { FormError, Input } from "../../ui/input";

export function PersonalKey({ locale }: { locale: Locale }) {
  const t = translator(locale);
  const router = useRouter();
  const [nonce, setNonce] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const result = useRef<HTMLDialogElement>(null);
  const value = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    // Clear the one-time value even when the browser keeps this page for Back.
    const dialog = result.current;
    const field = value.current;
    function clear() {
      if (field) field.value = "";
      dialog?.close();
    }
    window.addEventListener("pagehide", clear);
    return () => {
      window.removeEventListener("pagehide", clear);
      clear();
    };
  }, []);

  async function submit(form?: HTMLFormElement) {
    setBusy(true);
    setError(undefined);
    try {
      const body = new URLSearchParams({ action: form ? "issue" : "open", nonce });
      if (form) {
        const fields = new FormData(form);
        for (const name of ["name", "level", "days", "totp"])
          body.set(name, String(fields.get(name) ?? ""));
        const code = form.elements.namedItem("totp");
        if (code instanceof HTMLInputElement) code.value = "";
      }
      const response = await fetch("/oauth/keys", {
        method: "POST",
        body,
        cache: "no-store",
        redirect: "error",
      });
      if (response.status === 429) {
        setError(t("assist.wait"));
        return;
      }
      if (!response.ok) throw new Error();
      const answer = (await response.json()) as {
        outcome?: string;
        nonce?: string;
        token?: string;
      };
      if (!form && answer.nonce) setNonce(answer.nonce);
      else if (answer.outcome === "unavailable") setError(t("assist.wait"));
      else if (answer.outcome === "wrong_code") setError(t("assist.wrong"));
      else if (answer.outcome === "invalid_name") setError(t("assist.invalidName"));
      else if (answer.outcome === "issued" && answer.token && value.current && result.current) {
        setNonce("");
        result.current.showModal();
        value.current.value = answer.token;
        value.current.select();
        router.refresh();
      } else {
        setNonce("");
        setError(t(answer.outcome === "not_enrollable" ? "assist.ineligible" : "assist.failed"));
      }
    } catch {
      setError(t("assist.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="personal-key">
      {!nonce ? (
        <>
          <FormError text={error} />
          <button type="button" className="button" disabled={busy} onClick={() => submit()}>
            {t("assist.newKey")}
          </button>
        </>
      ) : (
        <form
          className="form assistant-consent"
          method="post"
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy) void submit(event.currentTarget);
          }}
        >
          <div className="personal-key__details">
            <Input name="name" label={t("assist.keyName")} autoComplete="off" maxLength={200} />
            <Input
              name="days"
              label={t("assist.days")}
              type="number"
              autoComplete="off"
              inputMode="numeric"
              min={1}
              max={30}
              defaultValue="30"
            />
          </div>
          <AssistantAccess t={t} level="write" />
          <Input
            name="totp"
            label={t("assist.code")}
            hint={t("assist.fresh")}
            autoComplete="one-time-code"
            inputMode="numeric"
            maxLength={10}
          />
          <FormError text={error} />
          <div className="assistant-actions">
            <button type="submit" className="button button--primary" disabled={busy}>
              {t("assist.issue")}
            </button>
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => {
                setNonce("");
                setError(undefined);
              }}
            >
              {t("appearance.confirm.cancel")}
            </button>
          </div>
        </form>
      )}
      <dialog
        ref={result}
        className="dialog"
        aria-labelledby="issued-key"
        onClose={() => {
          if (value.current) value.current.value = "";
        }}
      >
        <div className="dialog__body">
          <h3 id="issued-key" className="dialog__title">
            {t("assist.key")}
          </h3>
          <p className="room__text">{t("assist.once")}</p>
          <textarea
            rows={3}
            readOnly
            autoComplete="off"
            spellCheck={false}
            aria-label={t("assist.key")}
            className="field__input"
            ref={value}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="dialog__actions">
            <button
              type="button"
              className="button button--primary"
              onClick={() => result.current?.close()}
            >
              {t("shell.shortcuts.close")}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
