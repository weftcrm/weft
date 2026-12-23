// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The supplier form. The token arrives in the fragment, is posted for a
// preview that does not consume an open, then for a confirmed download.
// A resume of the same download keeps the same download id.
import { useEffect, useState } from "react";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface Preview {
  company: string;
  fileName: string;
  expiresAt: string;
}

function downloadIdOf(file: string, token: string): string {
  const key = `weft-share-${file}-${token}`;
  const saved = sessionStorage.getItem(key);
  if (saved && UUID.test(saved)) return saved;
  const made = crypto.randomUUID();
  sessionStorage.setItem(key, made);
  return made;
}

export function ShareForm({
  file,
  unavailable,
  download,
  company,
  fileName,
  expires,
}: {
  file: string;
  unavailable: string;
  download: string;
  company: string;
  fileName: string;
  expires: string;
}) {
  const [token, setToken] = useState("");
  const [preview, setPreview] = useState<Preview | null | undefined>(undefined);
  const [downloadId, setDownloadId] = useState("");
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
    setDownloadId(downloadIdOf(file, token));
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
        const data = (await answer.json()) as Preview;
        setPreview(data);
      })
      .catch(() => setPreview(null));
  }, [file, token]);
  if (preview === undefined) return null;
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
        {expires}: {preview.expiresAt}
      </p>
      <form className="form" method="post" action="/files/s/download">
        <input type="hidden" name="file" value={file} />
        <input type="hidden" name="token" value={token} />
        <input type="hidden" name="download" value={downloadId} />
        <button type="submit" className="button button--primary" disabled={downloadId === ""}>
          {download}
        </button>
      </form>
    </div>
  );
}
