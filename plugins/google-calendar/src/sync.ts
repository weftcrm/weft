// SPDX-License-Identifier: AGPL-3.0-only
export type Kind = "call" | "meeting" | "ticket" | "delivery";
export interface Policy {
  minutes: Record<Kind, number>;
  type: boolean;
  contact: boolean;
  place: boolean;
}
export const defaults: Policy = {
  minutes: { call: 30, meeting: 60, ticket: 60, delivery: 60 },
  type: false,
  contact: false,
  place: false,
};
export interface Slot {
  start: number;
  end: number;
}
export interface Appointment {
  kind: Kind;
  start: number;
  duration: number | null;
  name: string | null;
  site: string | null;
}
export function project(item: Appointment, policy: Policy) {
  const duration = item.duration ?? policy.minutes[item.kind] * 60000;
  return {
    summary: [policy.type ? item.kind : "Weft", policy.contact && item.name]
      .filter(Boolean)
      .join(" · "),
    location: policy.place ? (item.site ?? "") : "",
    start: { dateTime: new Date(item.start).toISOString() },
    end: { dateTime: new Date(item.start + duration).toISOString() },
  };
}

export interface Event {
  id: string;
  etag: string;
  status?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  summary?: string;
  /** "transparent" for an event that leaves its person free. */
  transparency?: string;
  recurringEventId?: string;
}
// Google supplies the occurrence id, including for exceptions to a series.
// Never use the series id or wall clock as the deduplication key.
export function readSlot(event: Event): Slot | null {
  const instant = (value?: string) =>
    value && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : Number.NaN;
  const start = instant(event.start?.dateTime);
  const end = instant(event.end?.dateTime);
  return Number.isFinite(start) && Number.isFinite(end) && end > start ? { start, end } : null;
}

function same(a: Slot, b: Slot) {
  return a.start === b.start && a.end === b.end;
}

export type Change = "none" | "push" | "pull" | "remove" | "confirm" | "conflict" | "retire";
// Missing from a delta means unchanged. Only an explicit tombstone means deleted.
export function reconcile(base: Slot, local: Slot | null, delta?: Event): Change {
  if (delta?.status === "cancelled") {
    if (!local) return "retire";
    return same(local, base) ? "confirm" : "conflict";
  }
  const remote = delta ? readSlot(delta) : base;
  if (!remote) return "conflict";
  if (!local) return same(remote, base) ? "remove" : "conflict";
  if (same(local, remote)) return "none";
  if (same(remote, base)) return "push";
  return same(local, base) ? "pull" : "conflict";
}

export interface Page {
  items?: Event[];
  nextPageToken?: string;
  nextSyncToken?: string;
}
export class ExpiredCursor extends Error {}
export async function collect(
  cursor: string | null,
  list: (cursor: string | null, page?: string) => Promise<Page>,
) {
  for (;;) {
    const events = new Map<string, Event>();
    let page: string | undefined;
    try {
      do {
        const batch = await list(cursor, page);
        for (const event of batch.items ?? []) events.set(event.id, event);
        page = batch.nextPageToken;
        if (!page) {
          if (!batch.nextSyncToken) throw new Error("Missing calendar checkpoint");
          return { events, cursor: batch.nextSyncToken };
        }
      } while (page);
    } catch (error) {
      if (!(error instanceof ExpiredCursor) || !cursor) throw error;
      cursor = null;
    }
  }
}

export interface Item extends Omit<Appointment, "duration"> {
  editable: boolean;
  cancelled: boolean;
}
export interface Link extends Slot {
  item: string;
  etag: string;
  actual: boolean;
  external?: boolean;
  date?: string;
  state?: "confirm" | "retired" | "conflict";
  choice?: "remote" | "local";
  projection?: string;
  remote?: Slot | null;
}
export interface PrivateEvent extends Partial<Slot> {
  summary: string;
  date?: string;
  /** The day after the last one of an event of whole days. */
  until?: string;
  /** The person marked the event as free in Google. */
  free?: true;
  etag: string;
}
export interface Snapshot {
  items: Record<string, Item>;
  links: Record<string, Link>;
  privateEvents: Record<string, PrivateEvent>;
  settings: Policy | null;
  today: string;
}
export interface Transport {
  get(id: string): Promise<Event>;
  insert(id: string, body: ReturnType<typeof project>): Promise<Event>;
  patch(id: string, etag: string, body: Partial<ReturnType<typeof project>>): Promise<Event>;
  remove(id: string, etag: string): Promise<void>;
}
export async function synchronize(
  snapshot: Snapshot,
  events: Map<string, Event>,
  api: Transport,
  identifier: (item: string) => string,
  fingerprint: (value: string) => string,
  onError: (error: unknown) => void = (error) => {
    throw error;
  },
) {
  const policy = snapshot.settings ?? defaults;
  const links = structuredClone(snapshot.links);
  const privateEvents = Object.assign(Object.create(null), snapshot.privateEvents) as Record<
    string,
    PrivateEvent
  >;
  const moves: { item: string; start: number }[] = [];
  const mapped = new Set<string>();
  for (const [id, b] of Object.entries(links)) {
    const item = snapshot.items[b.item];
    delete privateEvents[id];
    if (b.state === "retired") continue;
    if (!item && b.start < Date.now()) continue;
    mapped.add(b.item);
    const previous = { ...b };
    try {
      const remote = events.get(id) ?? (await api.get(id));
      const local =
        item && !item.cancelled
          ? project({ ...item, duration: b.actual ? b.end - b.start : null }, policy)
          : null;
      const slot = local
        ? { start: Date.parse(local.start.dateTime), end: Date.parse(local.end.dateTime) }
        : null;
      const other = readSlot(remote);
      if (b.external && !item) {
        b.state = "retired";
        continue;
      }
      if (
        b.date &&
        remote.start?.date === b.date &&
        remote.status !== "cancelled" &&
        slot &&
        same(slot, b)
      )
        continue;
      let action = reconcile(b, slot, remote);
      if (b.choice && b.etag === remote.etag && slot) {
        action =
          b.choice === "local"
            ? "push"
            : remote.status === "cancelled"
              ? "confirm"
              : other
                ? "pull"
                : "conflict";
      }
      delete b.choice;
      delete b.state;
      delete b.remote;
      b.etag = remote.etag;
      if (action === "retire" || action === "remove") {
        if (action === "remove" && !b.external) await api.remove(id, remote.etag);
        b.state = "retired";
        continue;
      }
      if (action === "confirm" || action === "conflict" || (action === "pull" && !item?.editable)) {
        b.state = action === "confirm" ? "confirm" : "conflict";
        if (action === "confirm" && slot) Object.assign(b, slot);
        b.remote = remote.status === "cancelled" ? null : other;
        continue;
      }
      if (!local || !slot) continue;
      const projection = fingerprint(JSON.stringify([local.summary, local.location]));
      if (action === "pull" && other) {
        if (other.start !== slot.start) moves.push({ item: b.item, start: other.start });
        if (other.end - other.start !== b.end - b.start) b.actual = true;
        Object.assign(b, other);
      } else {
        if (action === "push" || (!b.external && projection !== b.projection)) {
          const updated = await api.patch(
            id,
            remote.etag,
            b.external ? { start: local.start, end: local.end } : local,
          );
          b.etag = updated.etag;
          b.projection = projection;
        }
        Object.assign(b, slot);
      }
    } catch (error) {
      links[id] = previous;
      onError(error);
    }
  }
  for (const [key, item] of Object.entries(snapshot.items)) {
    if (mapped.has(key) || item.cancelled) continue;
    const id = identifier(key);
    const body = project({ ...item, duration: null }, policy);
    try {
      const created = await api.insert(id, body);
      links[id] = {
        item: key,
        etag: created.etag,
        start: item.start,
        end: Date.parse(body.end.dateTime),
        actual: false,
        projection: fingerprint(JSON.stringify([body.summary, body.location])),
      };
    } catch (error) {
      events.delete(id);
      delete privateEvents[id];
      onError(error);
    }
  }
  for (const [id, event] of events) {
    delete privateEvents[id];
    if (Object.hasOwn(links, id) || event.status === "cancelled") continue;
    const slot = readSlot(event);
    const date = event.start?.date;
    const until = event.end?.date;
    const details = {
      summary: (event.summary ?? "").slice(0, 200),
      etag: event.etag,
      ...(event.transparency === "transparent" ? { free: true as const } : {}),
    };
    if (slot && slot.end > Date.now()) privateEvents[id] = { ...details, ...slot };
    else if (date && until && until > date) {
      if (until > snapshot.today) privateEvents[id] = { ...details, date, until };
    } else if (date && date >= snapshot.today) privateEvents[id] = { ...details, date };
  }
  return { moves, links, privateEvents, before: snapshot.items, today: snapshot.today };
}
