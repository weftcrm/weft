// SPDX-License-Identifier: AGPL-3.0-only
// The list of Conversations: who has waited longest is first. The page writes every state in
// words, and says of a colleague's customer only that they wait.
import type { ConversationQueue, ConversationQueueRow } from "@weft/core";
import type { Locale } from "../../../i18n/locale";
import type { Translate } from "../../../i18n/translate";
import { channelLabelFor, INBOX_PATH } from "../../../lib/conversations";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { showTextAction } from "./actions";

const MINUTE = 60_000;
/** A message normally leaves within seconds. After this, the row says that it did not. */
const LEAVING = 10 * MINUTE;

export interface QueueFilters {
  readonly search: string;
  /** "all", or kind and line. */
  readonly channel: string;
  readonly archived: boolean;
  readonly page: number;
}

/** The address of the list with these filters. */
export function queuePath(filters: Partial<QueueFilters>): string {
  const query = new URLSearchParams();
  if (filters.search) query.set("q", filters.search);
  if (filters.channel && filters.channel !== "all") query.set("channel", filters.channel);
  if (filters.archived) query.set("view", "archived");
  if (filters.page && filters.page > 1) query.set("page", String(filters.page));
  return query.size ? `${INBOX_PATH}?${query}` : INBOX_PATH;
}

/** A wait in its largest unit: "5 min", "3 h", "2 days". */
export function waitText(
  since: string,
  now: string,
  locale: Locale,
  t: Translate,
  unitDisplay: "short" | "long" = "long",
): string {
  const minutes = Math.floor((Date.parse(now) - Date.parse(since)) / MINUTE);
  if (minutes < 1) return t("conversations.queue.now");
  const [value, unit] =
    minutes < 60
      ? [minutes, "minute"]
      : minutes < 1440
        ? [Math.floor(minutes / 60), "hour"]
        : [Math.floor(minutes / 1440), "day"];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay }).format(value);
}

/** The time of today, and the day with the time before today. */
export function momentText(at: string, now: string, locale: Locale, timeZone: string): string {
  const day = (value: string) =>
    new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(new Date(value));
  const same = day(at).slice(0, 4) === day(now).slice(0, 4);
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(day(at) === day(now)
      ? {}
      : { day: "numeric", month: "short", ...(same ? {} : { year: "numeric" }) }),
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(at));
}

/** Where a wait stands on the scale: the first hour takes as much room as the first day. */
const MARKS = [
  [0, 0],
  [10, 14],
  [60, 40],
  [240, 66],
  [1440, 88],
  [4320, 100],
] as const;
export function scalePlace(minutes: number): number {
  for (let i = 1; i < MARKS.length; i += 1) {
    const [from, left] = MARKS[i - 1] ?? MARKS[0];
    const [to, right] = MARKS[i] ?? MARKS[0];
    if (minutes <= to) return left + ((Math.max(minutes, 0) - from) / (to - from)) * (right - left);
  }
  return 100;
}

/** The waits of the page at a glance. The rows say the same in words. */
function WaitScale({
  rows,
  now,
  locale,
  t,
}: {
  rows: readonly ConversationQueueRow[];
  now: string;
  locale: Locale;
  t: Translate;
}) {
  const at = (minutes: number) => new Date(Date.parse(now) - minutes * MINUTE).toISOString();
  return (
    <div className="wait-scale" aria-hidden="true">
      {[0, 10, 60, 240, 1440].map((minutes) => (
        <span key={minutes} style={{ left: `${scalePlace(minutes)}%` }}>
          {waitText(at(minutes), now, locale, t, "short")}
        </span>
      ))}
      {rows.map((row, i) => (
        <i
          // biome-ignore lint/suspicious/noArrayIndexKey: a closed row has no id, on purpose.
          key={i}
          data-kind={row.channelKind}
          style={{
            left: `${scalePlace((Date.parse(now) - Date.parse(row.since ?? now)) / MINUTE)}%`,
          }}
        />
      ))}
    </div>
  );
}

/** What happened to the last message to the customer, and what a person can do now. */
function unsentText(row: ConversationQueueRow, now: string, t: Translate): string | null {
  if (!row.unsent) return null;
  if (row.unsent.status === "queued") {
    return Date.parse(now) - Date.parse(row.unsent.at) < LEAVING
      ? t("conversations.queue.leaving")
      : t("conversations.queue.stuck");
  }
  switch (row.unsent.reason) {
    case "limit":
      return t("conversations.queue.unsentLimit");
    case "blocked":
      return t("conversations.queue.unsentBlocked");
    case "handed_over":
      return t("conversations.queue.unsentHanded");
    case "order_cancelled":
      return t("conversations.queue.unsentCancelled");
    default:
      return t("conversations.queue.unsentAgain");
  }
}

function followerText(row: ConversationQueueRow, t: Translate): string | null {
  if (row.mine) return null;
  if (row.follower) return t("conversations.queue.follower", { name: row.follower });
  return row.contactId ? t("conversations.queue.followerHidden") : t("conversations.queue.nobody");
}

function Row({
  row,
  queue,
  current,
  fresh,
  filters,
  locale,
  t,
}: {
  row: ConversationQueueRow;
  queue: ConversationQueue;
  current: boolean;
  fresh: boolean;
  filters: QueueFilters;
  locale: Locale;
  t: Translate;
}) {
  const { now, timeZone } = queue;
  const at = row.since ?? row.lastMessageAt ?? now;
  // Without the queue the time zone of the company is not known either.
  const moment = queue.ready ? momentText(at, now, locale, timeZone) : "";
  const unsent = unsentText(row, now, t);
  const follower = followerText(row, t);
  const channel = channelLabelFor(t, row.channelKind, row.lineKey, row.channelLabel);
  const list = queuePath(filters);
  const href = row.opens
    ? `${list}${list.includes("?") ? "&" : "?"}thread=${encodeURIComponent(row.id ?? "")}#conversation`
    : `/contacts/${row.contactId}`;
  const text = row.text === "[Media]" ? t("conversations.text.media") : row.text;
  return (
    <li className="queue__row" data-row="" data-opens={row.opens}>
      <time dateTime={at} className="queue__time" title={moment}>
        {row.since ? (
          <>
            <span aria-hidden="true">{waitText(at, now, locale, t, "short")}</span>
            <span className="visually-hidden">
              {t("conversations.queue.waitsFor", { wait: waitText(at, now, locale, t) })}
            </span>
          </>
        ) : (
          moment
        )}
      </time>
      <div className="queue__body">
        <a className="queue__name" href={href} aria-current={current ? "true" : undefined}>
          <bdi>{row.contactName ?? t("conversations.threads.unnamed")}</bdi>
          {/* Who writes on two channels has two rows: a list of links tells them apart. */}
          <span className="visually-hidden">, {channel}</span>
        </a>
        {fresh ? <span className="badge badge--blue">{t("conversations.queue.new")}</span> : null}
        <span className="queue__meta">
          <span aria-hidden="true">{channel}</span>
          {row.since ? ` · ${moment}` : null}
          {follower ? (
            <>
              {" · "}
              <bdi>{follower}</bdi>
            </>
          ) : null}
        </span>
        {unsent ? (
          <span className={row.unsent?.status === "queued" ? "queue__note" : "queue__alert"}>
            <Icon name="alert" size={14} /> {unsent}
          </span>
        ) : null}
        {row.opens && row.lastDirection === "outbound" && row.lastStatus === "uncertain" ? (
          <span className="queue__note">{t("conversations.queue.uncertain")}</span>
        ) : null}
        {row.opposed ? (
          <span className="queue__note">{t("conversations.queue.opposed")}</span>
        ) : null}
        {row.cleared ? (
          <span className="queue__note">
            {row.cleared.by
              ? t("conversations.queue.cleared", {
                  name: row.cleared.by,
                  date: momentText(row.cleared.at, now, locale, timeZone),
                })
              : t("conversations.queue.clearedHidden", {
                  date: momentText(row.cleared.at, now, locale, timeZone),
                })}
          </span>
        ) : null}
        {row.opens ? null : (
          <span className="queue__note">
            {t("conversations.queue.closed")}
            {row.canGive ? (
              <>
                {" "}
                <a className="queue__take" href={`/contacts/${row.contactId}#give`}>
                  {t("conversations.queue.take")}
                </a>
              </>
            ) : null}
          </span>
        )}
        {row.subject || text || row.reserved ? (
          <span className="queue__text">
            {row.subject ? (
              <strong>
                <bdi>{row.subject}</bdi>
              </strong>
            ) : null}
            {row.reserved ? (
              t("conversations.text.reserved")
            ) : text ? (
              <bdi>
                {row.lastDirection === "outbound" ? t("conversations.text.ours", { text }) : text}
              </bdi>
            ) : null}
          </span>
        ) : null}
      </div>
    </li>
  );
}

export function QueueList({
  t,
  locale,
  queue,
  channels,
  filters,
  selected,
  fresh,
}: {
  t: Translate;
  locale: Locale;
  queue: ConversationQueue;
  channels: readonly { kind: string; lineKey: string; label: string }[];
  filters: QueueFilters;
  /** The conversation open next to the list. */
  selected: string | null;
  /** The conversations with a message this person has not opened. */
  fresh: ReadonlySet<string>;
}) {
  const waiting = queue.rows.filter((row) => row.since);
  const others = queue.rows.filter((row) => !row.since);
  const filtered = filters.search !== "" || filters.channel !== "all";
  const group = (label: string, rows: readonly ConversationQueueRow[], testId: string) =>
    rows.length ? (
      <section aria-label={label} className="queue__group">
        <h2>{label}</h2>
        <ol className="queue__rows" data-rows="" data-testid={testId}>
          {rows.map((row, i) => (
            <Row
              key={row.id ?? `${row.contactId}:${row.channelKind}:${row.lineKey}:${i}`}
              row={row}
              queue={queue}
              current={row.id !== undefined && row.id === selected}
              fresh={row.id !== undefined && fresh.has(row.id)}
              filters={filters}
              locale={locale}
              t={t}
            />
          ))}
        </ol>
      </section>
    ) : null;
  return (
    <div className="queue">
      {filters.archived || !queue.ready ? null : (
        <p className="queue__summary" role="status">
          {queue.waiting === 0 || !queue.first ? (
            t("conversations.queue.none")
          ) : (
            <>
              <strong>
                {queue.waiting === 1
                  ? t("conversations.queue.one")
                  : t("conversations.queue.many", { count: queue.waiting })}
                .
              </strong>{" "}
              {t("conversations.queue.first", {
                wait: waitText(queue.first, queue.now, locale, t),
              })}
            </>
          )}
        </p>
      )}
      {waiting.length ? <WaitScale rows={waiting} now={queue.now} locale={locale} t={t} /> : null}

      <form className="queue__filters" action={INBOX_PATH} data-testid="conversations-search">
        {queue.ready ? (
          <Input
            name="q"
            type="search"
            label={t("conversations.queue.search")}
            placeholder={t("conversations.queue.searchHint")}
            autoComplete="off"
            maxLength={200}
            defaultValue={filters.search}
            required={false}
          />
        ) : null}
        <Select
          name="channel"
          label={t("conversations.queue.channel")}
          required={false}
          defaultValue={filters.channel}
          options={[
            { value: "all", label: t("conversations.channel.all") },
            ...channels.map(({ kind, lineKey, label }) => ({
              value: `${kind}:${lineKey}`,
              label: channelLabelFor(t, kind, lineKey, label),
            })),
          ]}
        />
        {filters.archived ? <input type="hidden" name="view" value="archived" /> : null}
        <Submit label={t("conversations.queue.apply")} />
        {filtered ? (
          <a className="button button--ghost" href={queuePath({ archived: filters.archived })}>
            {t("conversations.queue.clearSearch")}
          </a>
        ) : null}
      </form>
      {queue.ready ? (
        <form action={showTextAction} className="queue__choice" data-testid="conversations-text">
          <input type="hidden" name="back" value={queuePath(filters)} />
          <input type="hidden" name="show" value={queue.showText ? "0" : "1"} />
          <Submit
            label={queue.showText ? t("conversations.text.hide") : t("conversations.text.show")}
          />
          <span className="field__hint">{t("conversations.text.hint")}</span>
        </form>
      ) : null}

      <div className="queue__list" data-testid="conversations-thread-list">
        {queue.rows.length === 0 ? (
          <div className="empty">
            <Icon name="message" />
            <strong>
              {filtered ? t("conversations.queue.notFound") : t("conversations.threads.empty")}
            </strong>
          </div>
        ) : filters.archived ? (
          group(t("conversations.queue.archived"), queue.rows, "conversations-archived")
        ) : (
          <>
            {group(t("conversations.queue.waiting"), waiting, "conversations-waiting")}
            {group(t("conversations.queue.others"), others, "conversations-others")}
          </>
        )}
      </div>
      {filters.page > 1 || queue.hasNext ? (
        <nav className="queue__pages" aria-label={t("conversations.page.label")}>
          {filters.page > 1 ? (
            <a
              className="button"
              rel="prev"
              href={queuePath({ ...filters, page: filters.page - 1 })}
            >
              {t("conversations.page.previous")}
            </a>
          ) : null}
          {queue.hasNext ? (
            <a
              className="button"
              rel="next"
              href={queuePath({ ...filters, page: filters.page + 1 })}
            >
              {t("conversations.page.next")}
            </a>
          ) : null}
        </nav>
      ) : null}
      <a className="queue__archive" href={queuePath({ archived: !filters.archived })}>
        {filters.archived
          ? t("conversations.queue.hideArchived")
          : t("conversations.queue.showArchived")}
      </a>
    </div>
  );
}
