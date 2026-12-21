// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The download form. The token arrives in the fragment and is posted with the
// form. It is removed from the address bar at once and is never written into
// the page the server sent.
import { useEffect, useState } from "react";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function DownloadForm({
  contact,
  file,
  label,
}: {
  contact: string;
  file: string;
  label: string;
}) {
  const [token, setToken] = useState("");
  useEffect(() => {
    const hash = window.location.hash.slice(1);
    if (TOKEN.test(hash)) setToken(hash);
    if (window.location.hash !== "") {
      const next = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(window.history.state, "", next);
    }
    // History may restore this document from the back/forward cache.
    const clearRestoredToken = (event: PageTransitionEvent) => {
      if (event.persisted) setToken("");
    };
    window.addEventListener("pageshow", clearRestoredToken);
    return () => window.removeEventListener("pageshow", clearRestoredToken);
  }, []);
  return (
    <form className="form" method="post" action="/files/c/download">
      <input type="hidden" name="contact" value={contact} />
      <input type="hidden" name="file" value={file} />
      <input type="hidden" name="token" value={token} />
      <button type="submit" className="button button--primary" disabled={token === ""}>
        {label}
      </button>
    </form>
  );
}
