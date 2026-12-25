// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// A link that needs a session leads here, and the browser brings its private code along. The page
// takes the code out of the address and keeps it nowhere, so the person opens the link again.
import { useEffect, useState } from "react";
import { clearFragment } from "../../lib/clear-fragment";

export function LinkAgain({ text }: { text: string }) {
  const [again, setAgain] = useState(false);
  useEffect(() => {
    if (window.location.hash !== "") setAgain(true);
    clearFragment();
  }, []);
  return again ? (
    <p className="room__text" role="status">
      {text}
    </p>
  ) : null;
}
