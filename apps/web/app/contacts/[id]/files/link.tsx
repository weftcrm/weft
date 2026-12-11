// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The download link is shown once. It arrives in the fragment of the address
// (#...), which the browser does not send to the server. The link is built in
// the browser and the fragment is removed from the address bar at once, so a
// refresh does not show it again and the server page never contains it.
import { useEffect, useState } from "react";

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function FileLinkOnce({
  contactId,
  fileId,
  label,
}: {
  contactId: string;
  fileId: string;
  label: string;
}) {
  const [href, setHref] = useState<string | null>(null);
  useEffect(() => {
    const token = window.location.hash.slice(1);
    const params = new URLSearchParams(window.location.search);
    if (params.get("done") === "linked" && params.get("linked") === fileId && TOKEN.test(token)) {
      const target = new URLSearchParams({ contact: contactId, file: fileId });
      setHref(`/files/c?${target.toString()}#${token}`);
    }
    if (window.location.hash !== "") {
      const next = `${window.location.pathname}${window.location.search}`;
      window.history.replaceState(window.history.state, "", next);
    }
  }, [contactId, fileId]);
  if (href === null) return null;
  return (
    <a href={href} rel="nofollow noreferrer" referrerPolicy="no-referrer">
      {label}
    </a>
  );
}
