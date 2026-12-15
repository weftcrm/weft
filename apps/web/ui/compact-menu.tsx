// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { useState } from "react";
import { Icon } from "./icon";

/** Local to the mounted workspace. A narrow window always has the full tab bar. */
export function CompactMenu({ label }: { label: string }) {
  const [compact, setCompact] = useState(false);
  return (
    <button
      type="button"
      className="shell__compact"
      aria-label={label}
      title={label}
      aria-pressed={compact}
      onClick={() => setCompact(!compact)}
    >
      <Icon name="panel" size={18} />
    </button>
  );
}
