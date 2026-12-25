// SPDX-License-Identifier: AGPL-3.0-only
/** The name that a person gives to a time zone: "Central European Time", never "Europe/Rome". */
export function zoneName(zone: string, locale: string): string {
  const name = new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "longGeneric" })
    .formatToParts(new Date())
    .find((part) => part.type === "timeZoneName")?.value;
  return name ?? zone;
}
