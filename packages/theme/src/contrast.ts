// SPDX-License-Identifier: AGPL-3.0-only
// WCAG 2.2 contrast and sRGB mixing, ported from design/identity/source/contrast.py.
// Every operation follows the Python reference in the same order, so the same
// colour gives the same bits: a parity test compares both on the reference
// values (test/python-reference.json).

/** Python's round() of a float: to the nearest integer, halves to the even one. */
export function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function channels(hex: string): [number, number, number] {
  const h = hex.replace(/^#/, "").slice(0, 6);
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function linear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

/** Relative luminance of a "#RRGGBB" colour (an alpha byte is ignored). */
export function luminance(hex: string): number {
  const [r, g, b] = channels(hex);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/** The contrast ratio of two colours, from 1 to 21. */
export function ratio(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** t = 0 gives a, t = 1 gives b, mixed per sRGB channel; upper-case "#RRGGBB". */
export function mix(a: string, b: string, t: number): string {
  const ca = channels(a);
  const cb = channels(b);
  return `#${ca
    .map((x, i) => {
      const y = cb[i] as number;
      return roundHalfEven(x + (y - x) * t)
        .toString(16)
        .toUpperCase()
        .padStart(2, "0");
    })
    .join("")}`;
}

/** A ratio cut (never rounded up) to one decimal, as the editor writes it. */
export function cutRatio(value: number): number {
  return Math.floor(value * 10) / 10;
}
