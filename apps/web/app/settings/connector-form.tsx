// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { listConnectors } from "@weft/core";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { FormError, Input } from "../../ui/input";
import { saveConnector } from "./connector-action";

export function ConnectorForm({
  item,
  locale,
}: {
  item: Awaited<ReturnType<typeof listConnectors>>[number];
  locale: Locale;
}) {
  const t = translator(locale);
  const router = useRouter();
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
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
        if (data.get("operation") === "disconnect") data.delete("token");
        sending.current = true;
        setBusy(true);
        setFailed(false);
        try {
          if (!navigator.onLine || !(await saveConnector(data))) setFailed(true);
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
        {item.plugin} · {item.connector}
      </h3>
      <input type="hidden" name="installation" value={item.installation} />
      <input type="hidden" name="connector" value={item.connector} />
      <input type="hidden" name="reference" value={item.reference ?? ""} />
      {item.origin ? (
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
          <Input
            name="token"
            label={t("vault.key")}
            type="password"
            autoComplete="new-password"
            maxLength={4096}
          />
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
