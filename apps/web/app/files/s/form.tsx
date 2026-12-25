// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The supplier form. The token arrives in the fragment, is posted for a
// preview that does not consume an open, then for a confirmed download.
// Each download starts from the beginning of the file and consumes one open.
import { type FormEvent, useEffect, useState } from "react";
import type { Locale } from "../../../i18n/locale";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface Preview {
  company: string;
  fileName: string;
  expiresAt: string;
}

/** The page language and the reader's own zone, named beside the time. */
export function expiryOf(value: string, locale: Locale, timeZone?: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    ...(timeZone ? { timeZone } : {}),
  }).format(date);
}

export function ShareForm({
  file,
  locale,
  unavailable,
  outdated,
  download,
  company,
  fileName,
  expires,
}: {
  file: string;
  locale: Locale;
  unavailable: string;
  outdated: string;
  download: string;
  company: string;
  fileName: string;
  expires: string;
}) {
  const [token, setToken] = useState("");
  const [preview, setPreview] = useState<Preview | "outdated" | null | undefined>(undefined);
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (TOKEN.test(hash)) setToken(hash);
    if (window.location.hash !== "") {
      const next = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(window.history.state, "", next);
    }
    const clearRestoredToken = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setToken("");
        setPreview(undefined);
      }
    };
    window.addEventListener("pageshow", clearRestoredToken);
    return () => window.removeEventListener("pageshow", clearRestoredToken);
  }, []);
  useEffect(() => {
    if (token === "" || !UUID.test(file)) {
      setPreview(null);
      return;
    }
    const body = new URLSearchParams({ file, token });
    void fetch("/files/s/preview", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    })
      .then(async (answer) => {
        if (!answer.ok) {
          setPreview(null);
          return;
        }
        const data = (await answer.json()) as Preview | { outdated: true };
        setPreview("outdated" in data ? "outdated" : data);
      })
      .catch(() => setPreview(null));
  }, [file, token]);
  function start(event: FormEvent<HTMLFormElement>) {
    const input = event.currentTarget.elements.namedItem("download");
    if (input instanceof HTMLInputElement) input.value = crypto.randomUUID();
  }
  if (preview === undefined) return null;
  if (preview === "outdated") {
    return (
      <p className="form__error" role="status" data-share-outdated="">
        {outdated}
      </p>
    );
  }
  if (preview === null) {
    return (
      <p className="form__error" role="status" data-share-unavailable="">
        {unavailable}
      </p>
    );
  }
  return (
    <div data-share-preview="">
      <p className="room__text">
        {company}: {preview.company}
      </p>
      <p className="room__text">
        {fileName}: {preview.fileName}
      </p>
      <p className="room__text">
        {expires}: {expiryOf(preview.expiresAt, locale)}
      </p>
      <form className="form" method="post" action="/files/s/download" onSubmit={start}>
        <input type="hidden" name="file" value={file} />
        <input type="hidden" name="token" value={token} />
        <input type="hidden" name="download" value="" />
        <button type="submit" className="button button--primary">
          {download}
        </button>
      </form>
    </div>
  );
}
