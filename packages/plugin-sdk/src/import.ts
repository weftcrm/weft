// SPDX-License-Identifier: MIT

/** Pass a trusted, session-bound reservePluginNumber callback from @weft/core. */
export async function reserveHistoricalNumbers(
  reserve: (pluginId: string, series: string, maximum: number) => Promise<number>,
  pluginId: string,
  series: string,
  numbers: Iterable<number>,
): Promise<number | undefined> {
  let maximum = 0;
  for (const number of numbers) {
    if (!Number.isSafeInteger(number) || number < 1)
      throw new RangeError("Invalid historical number");
    maximum = Math.max(maximum, number);
  }
  return maximum === 0 ? undefined : reserve(pluginId, series, maximum);
}
