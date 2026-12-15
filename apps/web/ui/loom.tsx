// SPDX-License-Identifier: AGPL-3.0-only

import ai from "./loom/ai-800.webp";
import aiLarge from "./loom/ai-1600.webp";
import core from "./loom/core-800.webp";
import coreLarge from "./loom/core-1600.webp";
import plugins from "./loom/plugins-800.webp";
import pluginsLarge from "./loom/plugins-1600.webp";

const layers = [
  ["core", core.src, coreLarge.src],
  ["plugins", plugins.src, pluginsLarge.src],
  ["ai", ai.src, aiLarge.src],
] as const;

/** The three transparent layers of the Weft mark, in their original order.
 * The welcome shares its entrance with the rail. Other placements stay still. */
export function Loom({
  variant,
  label,
}: {
  variant: "welcome" | "entry" | "small";
  label?: string;
}) {
  // A tall entry panel fills its height. Account for the parts of the
  // 800:656 source cropped off both sides when choosing its resolution.
  const sizes =
    variant === "entry"
      ? "(max-width: 760px) 100vw, max(50vw, 122vh)"
      : variant === "small"
        ? "360px"
        : "(max-width: 760px) 96vw, (max-width: 900px) 54vw, (max-width: 1600px) 45vw, 750px";
  return (
    <div
      className={`loom loom--${variant}`}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      {layers.map(([layer, src, large]) => (
        // biome-ignore lint/performance/noImgElement: both responsive sources are pre-compressed transparent layers, served as-is.
        <img
          key={layer}
          className={`loom__${layer}`}
          src={src}
          srcSet={`${src} 800w, ${large} 1600w`}
          sizes={sizes}
          width="800"
          height="656"
          fetchPriority={variant === "small" ? "auto" : "high"}
          alt=""
        />
      ))}
    </div>
  );
}

/** One woven chapter marker, on the same 4px grid as the public site. */
export function Stitch({ index }: { index: 0 | 1 | 2 | 3 | 4 }) {
  let cells = "";
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 5; y++) {
      if ((x + y * (index + 1)) % 5 < 2) cells += `M${x * 4} ${y * 4}h3v3h-3z`;
    }
  }
  return (
    <svg aria-hidden="true" width="31" height="19" viewBox="0 0 31 19" fill="currentColor">
      <path d={cells} />
    </svg>
  );
}
