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

/** Thread runs cross at the same angle as the original chevron. */
export function EntryWeave() {
  const edges = Array.from({ length: 66 }, (_, i) => {
    const turn = 556 - i * 9;
    const rise = (turn + 32) * 0.47;
    return <path key={turn} d={`M-32 ${450 - rise}L${turn} 450L-32 ${450 + rise}`} />;
  });
  const crossing = Array.from({ length: 35 }, (_, i) => {
    const start = 527 + i * 5;
    return <path key={start} d={`M-32 ${start}L682 ${start - 336}`} />;
  });
  return (
    <svg
      aria-hidden="true"
      className="weave"
      focusable="false"
      viewBox="0 0 640 900"
      preserveAspectRatio="xMidYMid slice"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
    >
      <g stroke="var(--accent-default)" strokeWidth="2.6">
        {edges}
      </g>
      <g opacity=".82">{crossing}</g>
      <g stroke="var(--nav-bright)" opacity=".66" transform="translate(0 900) scale(1 -1)">
        {crossing}
      </g>
      <g strokeWidth="2.2">{edges.slice(0, 10)}</g>
    </svg>
  );
}
