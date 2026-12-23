// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { PrivatePackagePreview as Preview, RecordAccessReview } from "@weft/core";
import { useRef, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { type MessageKey, translator } from "../../i18n/translate";
import { FormError } from "../../ui/input";
import { RecordAccessApproval } from "./record-access";

type PrivatePackagePreview = Preview & { currentVersion?: string };

const PRIVATE_ANSWERS = new Set([
  "manifest",
  "migration_invalid",
  "engine_mismatch",
  "unavailable",
  "content_refused",
  "denied",
  "install_conflict",
  "version_not_newer",
  "integrity_mismatch",
  "integrity_unavailable",
  "publisher_mismatch",
  "private_trust_unavailable",
  "private_package_invalid",
  "private_digest_mismatch",
  "private_publisher_untrusted",
  "private_signature_invalid",
  "private_approval_invalid",
  "private_approval_expired",
  "private_company_mismatch",
  "private_identity_mismatch",
  "consent_required",
  "erasure_review",
  "access_review",
  "unknown_permission",
]);

function shortFingerprint(hex: string): string {
  return hex.slice(0, 16);
}

interface InspectResponse {
  readonly ok: boolean;
  readonly preview?: PrivatePackagePreview;
  readonly answer?: string;
  readonly message?: string;
  readonly review?: RecordAccessReview;
  readonly redirect?: string;
}

export function PrivatePluginForm({ locale }: { locale: Locale }) {
  const t = translator(locale);
  const fileRef = useRef<HTMLInputElement>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<PrivatePackagePreview | null>(null);
  const [errorText, setErrorText] = useState<string | undefined>(undefined);
  // The database names what new people could read. The owner approves exactly that.
  const [review, setReview] = useState<RecordAccessReview | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  function formatError(answer?: string, message?: string): string {
    if (answer === "manifest" && message) return message;
    if (answer && PRIVATE_ANSWERS.has(answer)) {
      return t(`settings.plugins.answer.${answer}` as MessageKey);
    }
    return t("settings.plugins.answer.unavailable");
  }

  async function handleInspect(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const file = fileRef.current?.files?.[0] ?? null;
    if (!file) {
      setPreview(null);
      setErrorText(t("settings.plugins.answer.private_package_invalid"));
      return;
    }
    setBusy(true);
    setErrorText(undefined);
    setPreview(null);
    setReview(undefined);
    try {
      const body = new FormData();
      body.set("operation", "inspect");
      body.set("privatePackage", file);
      const response = await fetch("/settings/plugins/private", {
        method: "POST",
        body,
        cache: "no-store",
        redirect: "error",
      });
      const data = (await response.json()) as InspectResponse;
      if (!data.ok || !data.preview) {
        setSelectedFile(null);
        setErrorText(formatError(data.answer, data.message));
        return;
      }
      setSelectedFile(file);
      setPreview(data.preview);
    } catch {
      setSelectedFile(null);
      setErrorText(t("settings.plugins.answer.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  async function handleInstall(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preview || !selectedFile) return;
    const form = new FormData(event.currentTarget);
    if (form.get("consent") !== "yes") {
      setErrorText(t("settings.plugins.answer.consent_required"));
      return;
    }
    setBusy(true);
    setErrorText(undefined);
    try {
      const body = new FormData();
      body.set("operation", "install");
      body.set("privatePackage", selectedFile);
      body.set("consentDigest", preview.consentDigest);
      body.set("consent", "yes");
      if (form.get("erasure") === "yes") body.set("erasure", "yes");
      const access = form.get("access");
      if (typeof access === "string") body.set("access", access);
      const response = await fetch("/settings/plugins/private", {
        method: "POST",
        body,
        cache: "no-store",
        redirect: "error",
      });
      const data = (await response.json()) as InspectResponse;
      if (!data.ok || !data.redirect) {
        if (data.answer === "access_review") setReview(data.review);
        setErrorText(formatError(data.answer, data.message));
        return;
      }
      if (new URL(data.redirect, window.location.href).href === window.location.href)
        window.location.reload();
      else window.location.assign(data.redirect);
    } catch {
      setErrorText(t("settings.plugins.answer.unavailable"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="private-plugin">
      <h3>{t("settings.plugins.private.heading")}</h3>
      <FormError text={errorText} />
      <form className="form form--inline" onSubmit={handleInspect}>
        <label>
          {t("settings.plugins.private.file")}
          <input
            ref={fileRef}
            className="field__input"
            type="file"
            name="privatePackage"
            accept=".json,application/json"
            required
          />
        </label>
        <button type="submit" className="button" disabled={busy}>
          {t("settings.plugins.private.review")}
        </button>
      </form>
      {preview === null ? null : (
        <section
          className="room__section"
          data-private-preview={preview.pluginId}
          aria-label={t("settings.plugins.private.heading")}
        >
          <p>
            <strong>{preview.pluginId}</strong>{" "}
            {t("settings.plugins.identity", {
              version: preview.version,
              publisher: preview.publisher,
            })}
          </p>
          <p>
            {t("settings.plugins.private.publisher", {
              publisher: preview.publisher,
              key: shortFingerprint(preview.publisherKey),
            })}
          </p>
          <p>{t(`settings.plugins.private.approval.${preview.reviewMode}`)}</p>
          <p>
            {t("settings.plugins.private.digest", {
              digest: shortFingerprint(preview.packageDigest),
            })}
          </p>
          {preview.currentVersion ? (
            <p role="status">
              {t("settings.plugins.private.warning", { version: preview.currentVersion })}
            </p>
          ) : null}
          {preview.changedPermissions ? (
            <p>
              <strong>{t("settings.plugins.private.changed")}</strong> {preview.changedPermissions}
            </p>
          ) : null}
          {preview.hasCode ? <p>{t("settings.plugins.private.code")}</p> : null}
          <p>
            <strong>{t("settings.plugins.private.permissions")}</strong>
          </p>
          <p>{preview.permissions || t("settings.plugins.private.noPermissions")}</p>
          <form className="form" onSubmit={handleInstall}>
            {preview.erasureWeaker ? (
              <>
                <p role="status">{t("settings.plugins.private.erasureWeaker")}</p>
                <label>
                  <input type="checkbox" name="erasure" value="yes" required />{" "}
                  {t("settings.plugins.private.erasureAccept")}
                </label>
              </>
            ) : null}
            {review === undefined ? null : <RecordAccessApproval t={t} review={review} />}
            <label>
              <input type="checkbox" name="consent" value="yes" required />{" "}
              {t("settings.plugins.private.consent")}
            </label>
            <div className="form form--inline">
              <button type="submit" className="button button--primary" disabled={busy}>
                {t("settings.plugins.private.install")}
              </button>
              <button
                type="button"
                className="button"
                disabled={busy}
                onClick={() => {
                  setPreview(null);
                  setSelectedFile(null);
                }}
              >
                {t("settings.plugins.private.cancel")}
              </button>
            </div>
          </form>
        </section>
      )}
    </div>
  );
}
