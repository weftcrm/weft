// SPDX-License-Identifier: AGPL-3.0-only

/** A set of threads turning through the angle of the Weft mark. */
export function Weave() {
  const thread = (i: number) => {
    const x = 225 + 8 * i;
    const y = 320 - i * 5;
    return `M-100 ${-80 + i * 9} C${x - 130} ${-80 + i * 9} ${x - 120} ${y} ${x} ${y}
      S${720 - 3 * i} ${730 + i * 4} 940 ${690 + i * 5}`;
  };
  const threads = Array.from({ length: 60 }, (_, i) => thread(i)).map((path) => (
    <path key={path} d={path} />
  ));
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      className="weave"
      viewBox="0 0 760 840"
      preserveAspectRatio="xMidYMid slice"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
    >
      <g opacity=".65">{threads}</g>
      <g transform="translate(0 840) scale(1 -1)">{threads}</g>
    </svg>
  );
}
