// SPDX-License-Identifier: AGPL-3.0-only

/** Folded weft threads turn through the angle of the chevron in the wordmark. */
export function Threads() {
  const threads = Array.from({ length: 19 }, (_, i) => {
    const turn = 54 + i * 7;
    return (
      <path
        key={turn}
        d={`M-8 ${36 - i * 2} L${turn} 96 L-8 ${156 + i * 2} M${turn + 14} 96 l120 -56`}
      />
    );
  });
  return (
    <div className="shell__threads" aria-hidden="true">
      <svg
        aria-hidden="true"
        viewBox="0 0 232 192"
        fill="none"
        stroke="currentColor"
        focusable="false"
      >
        {threads}
      </svg>
    </div>
  );
}
