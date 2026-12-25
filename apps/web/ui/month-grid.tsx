// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { type KeyboardEvent, useEffect, useState } from "react";

/** Every date is a working link before hydration. With JS, tab into the
 * selected date once and move across the calendar with the arrow keys. */
export function MonthGrid({
  month,
  weekdays,
  offset,
  days,
  selected,
}: {
  month: string;
  weekdays: string[];
  offset: number;
  days: { iso: string; label: string; busy: boolean }[];
  selected: number;
}) {
  const [stop, setStop] = useState<number>();
  useEffect(() => setStop(selected), [selected]);

  function move(event: KeyboardEvent<HTMLAnchorElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const column = (index + offset) % 7;
    const steps: Record<string, number> = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -7,
      ArrowDown: 7,
      Home: -column,
      End: 6 - column,
    };
    const step = steps[event.key];
    if (typeof step !== "number") return;
    event.preventDefault();
    const target = Math.max(0, Math.min(index + step, days.length - 1));
    event.currentTarget.closest("table")?.querySelectorAll("a")[target]?.focus();
  }

  return (
    <table className="month" role={stop === undefined ? undefined : "grid"} aria-label={month}>
      <thead>
        <tr>
          {weekdays.map((name) => (
            <th key={name} scope="col">
              {name}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {Array.from({ length: Math.ceil((offset + days.length) / 7) }, (_, row) => {
          const start = row * 7 - offset;
          return (
            <tr key={start}>
              {weekdays.map((name, column) => {
                const index = start + column;
                const day = days[index];
                return (
                  <td key={name}>
                    {day ? (
                      <a
                        href={`/agenda?day=${day.iso}`}
                        aria-label={day.label}
                        data-busy={day.busy || undefined}
                        aria-current={index === selected ? "date" : undefined}
                        tabIndex={stop === undefined || stop === index ? undefined : -1}
                        onFocus={() => setStop(index)}
                        onKeyDown={(event) => move(event, index)}
                      >
                        {index + 1}
                      </a>
                    ) : null}
                  </td>
                );
              })}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
