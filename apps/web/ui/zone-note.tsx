// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useSyncExternalStore } from "react";
import { zoneName } from "../lib/zone";
import { Icon } from "./icon";

const never = () => () => undefined;

/**
 * The time zone of a clock on the page, only where the clock of the device is another one.
 * Without JavaScript nobody can compare the two, so the page always says it.
 */
export function ZoneNote({
  zone,
  locale,
  id,
  className,
}: {
  zone: string;
  locale: string;
  id?: string;
  className?: string;
}) {
  const name = zoneName(zone, locale);
  const device = useSyncExternalStore(
    never,
    () => zoneName(Intl.DateTimeFormat().resolvedOptions().timeZone, locale),
    () => null,
  );
  const note = (
    <>
      <Icon name="clock" size={14} />
      {name}
    </>
  );
  return (
    <span className={className} id={id} hidden={device === name}>
      {device === null ? <noscript>{note}</noscript> : device === name ? null : note}
    </span>
  );
}
