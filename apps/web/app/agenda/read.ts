// SPDX-License-Identifier: AGPL-3.0-only
// One day of the reader, for Home and Agenda: the activities and the after-sales visits in one
// order of time, the late tasks, and the days of the calendar that hold something.
import {
  type Activity,
  AFTER_SALES,
  type Agenda,
  afterSalesDay,
  type OverdueTasks,
  type PersonActor,
  readAgendaDays,
  readAgendaShops,
  readOverdueTasks,
} from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { readPluginMenuView } from "../../lib/plugins-menu";
import type { Visit } from "../../ui/activity-list";
import { calendarRange } from "../../ui/day";
import { asPerson, readAgendaFor, whenAvailable } from "../contacts/read";

export interface Day extends Omit<Agenda, "rows"> {
  readonly rows: readonly (Activity | Visit)[];
  readonly late: OverdueTasks;
  /** The days with something, or null when the database cannot tell yet. */
  readonly busy: ReadonlySet<string> | null;
}

/**
 * Puts each visit before the first activity with a later clock. The activities keep their order.
 * A page of a long day holds the visits of its own hours: from `from`, up to its last activity
 * when another page follows.
 */
export function withVisits(
  { rows, next }: Pick<Agenda, "rows" | "next">,
  visits: readonly Visit[],
  from: string | null,
): (Activity | Visit)[] {
  const clock = (entry: { localTime: string }) => entry.localTime.slice(11, 16);
  const last = rows.at(-1);
  const until = next && last ? clock(last) : null;
  const waiting = visits.filter(
    (visit) => (from === null || clock(visit) >= from) && (until === null || clock(visit) < until),
  );
  const day: (Activity | Visit)[] = [];
  for (const row of rows) {
    while (waiting[0] && clock(waiting[0]) < clock(row)) day.push(waiting.shift() as Visit);
    day.push(row);
  }
  return [...day, ...waiting];
}

export interface Shop {
  readonly id: string;
  readonly name: string | null;
}

/** The shops whose Agenda the person may open: none on a database that cannot tell. */
export async function readShops(person: PersonActor): Promise<readonly Shop[]> {
  const shops = await asPerson((pool, company) =>
    whenAvailable("agenda_shops", () => readAgendaShops(pool, company, person)),
  );
  return shops ?? [];
}

export async function readDayFor(
  person: PersonActor,
  locale: Locale,
  day: string | null,
  after: string | null = null,
  from: string | null = null,
  shop: string | null = null,
): Promise<Day | undefined> {
  const [agenda, plugin] = await Promise.all([
    readAgendaFor(person, day, after, shop),
    readPluginMenuView(person, AFTER_SALES),
  ]);
  if (!agenda) return undefined;
  const visiting = plugin?.publisher === "weft";
  const range = calendarRange(agenda.day);
  return asPerson(async (pool, company) => {
    const [cases, late, busy] = await Promise.all([
      visiting ? afterSalesDay(pool, company, person, agenda.day, shop) : [],
      whenAvailable("agenda_overdue", () => readOverdueTasks(pool, company, person, shop)),
      whenAvailable("agenda_days", () =>
        readAgendaDays(pool, company, person, range.from, range.to, visiting, shop),
      ),
    ]);
    const visits = cases.map(
      (row): Visit => ({
        kind: "visit",
        id: row.id,
        localTime: `${agenda.day}T${row.local_time}`,
        title: plugin?.content.title[locale] ?? "",
        contactName: row.name,
        colleague: row.colleague ?? null,
        href: `/plugins/${AFTER_SALES}?focus=${row.id}#case-${row.id}`,
      }),
    );
    return {
      ...agenda,
      rows: withVisits(agenda, visits, after ? from : null),
      late: late ?? { rows: [], more: false },
      busy: busy ? new Set(busy) : null,
    };
  });
}
