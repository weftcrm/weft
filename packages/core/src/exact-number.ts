// SPDX-License-Identifier: AGPL-3.0-only
// The one rule for the numbers of a file that a person imports: Weft keeps the same number, or refuses
// the file and names the line. JSON.parse rounds in silence.

/** A JSON number as sign, digits without outer zeros and power of ten: equal only for equal values. */
function decimal(text: string): string | undefined {
  const parts = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!parts) return undefined;
  const [, sign, whole = "", fraction = "", power = "0"] = parts;
  const digits = whole + fraction;
  let start = 0;
  let end = digits.length;
  while (digits[start] === "0") start++;
  if (start === end) return "0";
  while (digits[end - 1] === "0") end--;
  const exponent = BigInt(power) - BigInt(fraction.length) + BigInt(digits.length - end);
  return `${sign}${digits.slice(start, end)}e${exponent}`;
}

/** The line of the first number that would be saved as another number. The text is valid JSON. */
export function inexactLine(text: string): number | undefined {
  // A string is matched whole, so a number inside one is text.
  for (const { 0: token, index } of text.matchAll(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*/g))
    if (token[0] !== '"' && decimal(token) !== decimal(JSON.stringify(JSON.parse(token))))
      return text.slice(0, index).split("\n").length;
  return undefined;
}
