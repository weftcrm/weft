// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { PushDevice } from "@weft/core";
import { useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { Icon } from "../../ui/icon";
import { FormError, Input } from "../../ui/input";
import { enablePushAction, removePushAction } from "./actions";

export function PushSettings({
  devices,
  publicKey,
  locale,
}: {
  devices: PushDevice[];
  publicKey: string;
  locale: Locale;
}) {
  const t = translator(locale);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const active = devices.some((device) => device.current);
  async function enable(label: string) {
    setBusy(true);
    setError(undefined);
    try {
      if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) {
        setError(t("push.unsupported"));
        return;
      }
      if ((await Notification.requestPermission()) !== "granted") {
        setError(t("push.permission"));
        return;
      }
      await navigator.serviceWorker.register("/push.js");
      const registration = await navigator.serviceWorker.ready;
      const key = Uint8Array.from(atob(publicKey.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
        c.charCodeAt(0),
      );
      const current = await registration.pushManager.getSubscription();
      const saved = current?.options.applicationServerKey;
      if (
        current &&
        (!saved ||
          saved.byteLength !== key.length ||
          new Uint8Array(saved).some((v, i) => v !== key[i]))
      )
        await current.unsubscribe();
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      });
      const { keys } = subscription.toJSON();
      if (
        !keys?.p256dh ||
        !keys.auth ||
        !(await enablePushAction(label, subscription.endpoint, keys.p256dh, keys.auth))
      ) {
        setError(t("push.failed"));
      }
    } catch {
      setError(t("push.failed"));
    } finally {
      setBusy(false);
    }
  }
  async function remove(device: PushDevice) {
    setBusy(true);
    setError(undefined);
    try {
      if (!(await removePushAction(device.id))) {
        setError(t("push.removeFailed"));
        return;
      }
      if (device.current && "serviceWorker" in navigator) {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        await subscription?.unsubscribe();
      }
    } catch {
      setError(t("push.removeFailed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="push-settings" aria-labelledby="push-title">
      <h3 id="push-title" className="room__heading">
        {t("push.title")}
      </h3>
      <p className="room__text">{t("push.intro")}</p>
      {devices.length > 0 && (
        <ul>
          {devices.map((device) => (
            <li key={device.id}>
              <span>
                {device.label}
                {device.current && <small>{t("push.current")}</small>}
              </span>
              <button
                className="button"
                type="button"
                disabled={busy}
                onClick={() => remove(device)}
              >
                {t("push.remove")}
                <span className="shell__hidden"> {device.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {!active &&
        (devices.length >= 5 ? (
          <p className="room__text">{t("push.limit")}</p>
        ) : (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              void enable(String(new FormData(event.currentTarget).get("label")));
            }}
          >
            <Input
              name="label"
              label={t("push.label")}
              placeholder={t("push.example")}
              maxLength={60}
              autoComplete="off"
              hint={t("push.iphone")}
            />
            <button className="button button--primary" disabled={busy} type="submit">
              <Icon name="bell" size={16} />
              {t("push.enable")}
            </button>
          </form>
        ))}
      <FormError text={error} />
    </section>
  );
}
