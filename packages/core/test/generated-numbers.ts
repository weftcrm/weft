// SPDX-License-Identifier: AGPL-3.0-only

/** JSON numbers of 1 to 24 digits, with and without a point and a power. Every run has the same. */
export function generatedNumbers(count: number): string[] {
  let seed = 20261224;
  const below = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  const digits = (length: number) => Array.from({ length }, () => below(10)).join("");
  return Array.from({ length: count }, () => {
    const whole = below(4) ? `${1 + below(9)}${digits(below(12))}` : "0";
    const fraction = below(3) ? `.${digits(1 + below(12))}` : "";
    const power = below(3) ? "" : `${below(2) ? "e" : "E"}${["", "+", "-"][below(3)]}${below(40)}`;
    return `${below(4) ? "" : "-"}${whole}${fraction}${power}`;
  });
}
