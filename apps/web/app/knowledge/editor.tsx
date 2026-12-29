// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { KnowledgeSource } from "@weft/core";
import { useEffect, useState } from "react";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { DraftForm } from "../../ui/kept-forms";

type Option = { id: string; name: string };
export function Editor({
  locale,
  source,
  available,
  roles,
  sites,
  extract,
  save,
}: {
  locale: Locale;
  source: KnowledgeSource | undefined;
  available: boolean;
  roles: Option[];
  sites: Option[];
  extract: (data: FormData) => Promise<string | null>;
  save: (previous: string | null, data: FormData) => Promise<string>;
}) {
  const t = translator(locale);
  // React starts with the saved audience. An earlier browser edit could leave
  // a different selection on screen until the next render resets it.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [body, setBody] = useState(source?.body ?? "");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [visibility, setVisibility] = useState(source?.role ? "team" : "owner");
  function replace(text: string) {
    setBody(text);
    setConfirmed(false);
  }
  return (
    <fieldset className="field" disabled={!ready} aria-labelledby="knowledge-review">
      <h2 id="knowledge-review">{t("knowledge.review")}</h2>
      {!ready && <p role="status">{t("knowledge.loading")}</p>}
      <p>{t("knowledge.warning")}</p>
      {available ? (
        <form
          className="form"
          onSubmit={async (event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const file = data.get("pdf");
            setBusy(true);
            try {
              const value =
                file instanceof File && file.size <= 768 * 1024 ? await extract(data) : null;
              setFailed(!value);
              if (value) replace(value);
            } catch {
              setFailed(true);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label className="field">
            {t("knowledge.pdf")}
            <input type="file" name="pdf" accept="application/pdf" required />
          </label>
          <button className="button" type="submit" disabled={busy}>
            {t("knowledge.extract")}
          </button>
        </form>
      ) : (
        <p>{t("knowledge.off")}</p>
      )}
      {failed ? <p role="alert">{t("knowledge.unreadable")}</p> : null}
      <DraftForm
        className="form"
        save={save}
        onChange={(event) => {
          if (!(event.target instanceof HTMLInputElement && event.target.name === "confirmed"))
            setConfirmed(false);
        }}
      >
        <label className="field">
          {t("knowledge.language")}
          <select name="language" required defaultValue={source?.language ?? locale}>
            <option value="it">Italiano</option>
            <option value="en">English</option>
          </select>
        </label>
        <label className="field">
          {t("knowledge.name")}
          <input name="title" defaultValue={source?.title} maxLength={120} required />
        </label>
        <label className="field">
          {t("knowledge.body")}
          <textarea
            name="body"
            value={body}
            rows={10}
            onChange={(event) => replace(event.target.value)}
            required
          />
        </label>
        <label className="field">
          {t("knowledge.audience")}
          <select
            name="visibility"
            value={visibility}
            onChange={(event) => setVisibility(event.target.value)}
          >
            <option value="owner">{t("knowledge.owner")}</option>
            <option value="team">{t("knowledge.team")}</option>
            <option value="publish">{t("knowledge.public")}</option>
          </select>
        </label>
        {visibility === "team" ? (
          <>
            <label className="field">
              {t("knowledge.role")}
              <select name="role" required defaultValue={source?.role ?? ""}>
                <option value="">—</option>
                {roles.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              {t("knowledge.site")}
              <select name="site" required defaultValue={source?.site ?? ""}>
                <option value="">—</option>
                {sites.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : null}
        <label>
          <input
            name="confirmed"
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            required
          />
          {t(visibility === "publish" ? "knowledge.confirmPublic" : "knowledge.confirm")}
        </label>
        <button type="submit" className="button" disabled={busy || !confirmed}>
          {t(visibility === "publish" ? "knowledge.publish" : "knowledge.save")}
        </button>
      </DraftForm>
    </fieldset>
  );
}
