// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { listConnectors, listInbound } from "@weft/core";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { FormError, Input } from "../../ui/input";
import { saveConnector } from "./connector-action";

export function ConnectorForm({
  item,
  locale,
}: {
  item:
    | Awaited<ReturnType<typeof listConnectors>>[number]
    | Awaited<ReturnType<typeof listInbound>>[number];
  locale: Locale;
}) {
  const t = translator(locale);
  const router = useRouter();
  const sending = useRef(false);
  const [issued, setIssued] = useState<{ secret: string; reference: string } | null>(null);
  useEffect(() => {
    if (!issued) return;
    const clear = () => setIssued(null);
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, [issued]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (issued)
    return (
      <div className="form">
        <h3>
          {item.plugin} · {item.connector} {"action" in item && item.action}
        </h3>
        <p>{issued.reference}</p>
        <label>
          {t("vault.secret")}
          <input
            type="text"
            readOnly
            autoComplete="off"
            value={issued.secret}
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
        <button
          type="button"
          className="button"
          onClick={() => {
            setIssued(null);
            router.refresh();
          }}
        >
          {t("vault.copied")}
        </button>
      </div>
    );
  return (
    <form
      className="form"
      method="post"
      onSubmit={async (event) => {
        event.preventDefault();
        if (sending.current) return;
        const form = event.currentTarget;
        const data = new FormData(form, (event.nativeEvent as SubmitEvent).submitter);
        const field = form.elements.namedItem("token");
        if (field instanceof HTMLInputElement) field.value = "";
        if (data.has("delegation") || data.get("operation") === "disconnect") data.delete("token");
        sending.current = true;
        setBusy(true);
        setFailed(false);
        try {
          const result = navigator.onLine && (await saveConnector(data));
          if (!result) setFailed(true);
          else if (typeof result === "object") setIssued(result);
          else router.refresh();
        } catch {
          setFailed(true);
        } finally {
          sending.current = false;
          setBusy(false);
        }
      }}
    >
      <h3>
        {item.plugin} · {item.connector} {"action" in item && " · " + item.action}
      </h3>
      <input type="hidden" name="installation" value={item.installation} />
      <input type="hidden" name="connector" value={item.connector} />
      <input type="hidden" name="reference" value={item.reference ?? ""} />
      {"responses" in item &&
        item.reference &&
        item.responses?.map(({ action, enabled }) => (
          <button
            key={action}
            type="submit"
            className="button"
            disabled={busy || (!enabled && !item.enabled)}
            formNoValidate
            name="delegation"
            value={(enabled ? "disable:" : "enable:") + action}
          >
            {t(enabled ? "vault.revokeDelegation" : "vault.delegate")} · {action}
          </button>
        ))}
      {"action" in item ? (
        <>
          <input type="hidden" name="inbound" value={item.action} />
          <p className="room__text">{item.reference}</p>
        </>
      ) : item.origin ? (
        <>
          <p className="room__text">{item.origin}</p>
          <input type="hidden" name="origin" value={item.origin} />
        </>
      ) : (
        <Input name="origin" label={t("vault.origin")} autoComplete="off" maxLength={300} />
      )}
      <FormError text={failed ? t("vault.failed") : undefined} />
      {item.enabled && (
        <>
          {!("action" in item) && (
            <Input
              name="token"
              label={t("vault.key")}
              type="password"
              autoComplete="new-password"
              maxLength={4096}
            />
          )}
          <button type="submit" className="button button--primary" disabled={busy}>
            {t(item.reference ? "vault.rotate" : "vault.connect")}
          </button>
        </>
      )}
      {item.reference && (
        <button
          type="submit"
          name="operation"
          value="disconnect"
          className="button"
          disabled={busy}
          formNoValidate
        >
          {t("vault.disconnect")}
        </button>
      )}
    </form>
  );
}

export function EffectReview({
  effect,
  connector,
  started,
  locale,
}: {
  effect: string;
  connector: string;
  started: string;
  locale: Locale;
}) {
  const t = translator(locale);
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <form
      className="form"
      onSubmit={async (e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        setBusy(true);
        try {
          const result = navigator.onLine && (await saveConnector(data));
          if (!result) setFailed(true);
          else router.refresh();
        } catch {
          setFailed(true);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p>{t("vault.uncertain")}</p>
      <p>
        {connector} · {effect} · {started}
      </p>
      <input type="hidden" name="effect" value={effect} />
      <FormError text={failed ? t("vault.failed") : undefined} />
      <button type="submit" className="button" disabled={busy}>
        {t("vault.verify")}
      </button>
    </form>
  );
}
