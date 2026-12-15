// SPDX-License-Identifier: AGPL-3.0-only
import { useId } from "react";

// The public site's Sales cloth. Alternate crossings leave a 30-unit gap
// where a horizontal bundle passes over a vertical one.
const warp = Array.from({ length: 6 }, (_, row) => {
  const d = Array.from({ length: 10 }, (_, i) => {
    const edge = 25 + row * 50 + i - 4;
    const y = 40 + row * 44 - 14 + i * 3;
    return `M0 ${edge}C78 ${edge} 68 ${y} 132 ${y}H303C${355 + i * 2} ${y} ${329 + i * 5} ${edge} 422 ${edge}`;
  }).join("");
  return { d, gradient: row % 2 };
});

const weft = Array.from({ length: 5 }, (_, column) => {
  const x = 137 + column * 38;
  let blue = "";
  let orange = "";
  for (let i = 0; i < 10; i++) {
    const strand = `M${x + i * 3} 0v300`;
    if (column === 3 && i >= 5 && i <= 7) orange += strand;
    else blue += strand;
  }
  return { x, blue, orange, gradient: column % 2, skip: column % 2 === 0 ? 25 : 69 };
});

/** The vertical threads appear only when Sales is actually available. */
export function SalesCloth({ ready }: { ready: boolean }) {
  const id = useId();
  return (
    <svg
      className="sales-cloth"
      viewBox="0 0 422 300"
      fill="none"
      strokeWidth="2.35"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        {[0, 1].map((pass) => (
          <linearGradient
            key={pass}
            id={`${id}-warp-${pass}`}
            gradientUnits="userSpaceOnUse"
            x1={150 + 38 * pass}
            x2={188 + 38 * pass}
            spreadMethod="reflect"
          >
            <stop stopColor="#6e7bf2" />
            <stop offset="1" stopColor="#3038a4" />
          </linearGradient>
        ))}
        {[0, 1].map((pass) => (
          <linearGradient
            key={pass}
            id={`${id}-weft-${pass}`}
            gradientUnits="userSpaceOnUse"
            x1="0"
            x2="0"
            y1={84 - 44 * pass}
            y2={128 - 44 * pass}
            spreadMethod="reflect"
          >
            <stop stopColor="#a6b4ff" />
            <stop offset="1" stopColor="#6979e8" />
          </linearGradient>
        ))}
      </defs>
      {warp.map(({ d, gradient }) => (
        <path key={d} d={d} stroke={`url(#${id}-warp-${gradient})`} />
      ))}
      <g className="sales-cloth__weft" data-ready={ready}>
        {weft.map(({ x, skip, blue, orange, gradient }) => (
          <g key={x} strokeDasharray={`${skip} 30 58 30 58 30 58 30`}>
            <path stroke={`url(#${id}-weft-${gradient})`} d={blue} />
            {orange ? <path stroke="#fc6320" d={orange} /> : null}
          </g>
        ))}
      </g>
    </svg>
  );
}
