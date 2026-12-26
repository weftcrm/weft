// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import type { LineItem, PricedKind, SeenPrice } from "@weft/core";
import {
  type FormEvent,
  Fragment,
  startTransition,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import type { Locale } from "../../../i18n/locale";
import { translator } from "../../../i18n/translate";
import { Icon } from "../../../ui/icon";
import { changePriceAction, type PriceChange } from "./actions";

export interface PriceRow {
  readonly id: string;
  readonly product: string;
  readonly variant: string;
  /** What the price is for: an article of a plugin, or any quote. */
  readonly use: string;
  readonly article?: string;
  readonly linked: boolean;
  readonly withdrawn: boolean;
  readonly amount: string;
  readonly list: string;
  readonly variantId: string;
  /** The price on this page. A change is saved only while it is still this one. */
  readonly seen: SeenPrice;
  readonly tax?: string;
}
export interface PriceTableList {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly rows: readonly PriceRow[];
}
const SHOWN = ["sale", "withdrawn", "all"] as const;
type Shown = (typeof SHOWN)[number];

/** Letters without accents or case, so "caffe" finds "Caffè". */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The prices of every list with search. A change is asked of the server, which checks it again. */
export function PriceTable({
  locale,
  lists,
  kinds,
  change,
  withdraw,
}: {
  locale: Locale;
  lists: readonly PriceTableList[];
  /** The kinds of line whose articles a price can be for. */
  kinds: readonly PricedKind[];
  change: boolean;
  withdraw: boolean;
}) {
  const t = translator(locale);
  const id = useId();
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState<Shown>("all");
  const [open, setOpen] = useState<{ id: string; form: "amount" | "link" }>();
  const [answer, setAnswer] = useState<{ text: string; done: boolean }>();
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  /** The row that was changed last, where the focus returns. */
  const last = useRef("");
  const table = useRef<HTMLDivElement>(null);

  const words = plain(query).split(/\s+/).filter(Boolean);
  const found = lists.map((list) => ({
    ...list,
    rows: list.rows.filter(({ product, variant, use, article = "" }) => {
      const text = plain(`${product} ${variant} ${use} ${article}`);
      return words.every((word) => text.includes(word));
    }),
  }));
  const fits = (row: PriceRow, which: Shown) =>
    which === "all" || row.withdrawn === (which === "withdrawn");
  const count = (which: Shown) =>
    found.reduce((sum, { rows }) => sum + rows.filter((row) => fits(row, which)).length, 0);

  // A button or a form that goes away drops the focus: back to its row. A row that is gone
  // leaves the message. A person who is already somewhere else stays there.
  // biome-ignore lint/correctness/useExhaustiveDependencies: these three can take a button away
  useEffect(() => {
    if (!last.current || document.activeElement !== document.body) return;
    const at = table.current?.querySelector<HTMLElement>(`[data-price="${last.current}"] button`);
    (at ?? table.current?.querySelector<HTMLElement>("[data-answer]"))?.focus();
  }, [open, lists, answer]);
  function close(row: string) {
    last.current = row;
    setOpen((now) => (now?.id === row ? undefined : now));
  }
  function send(asked: PriceChange) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    startTransition(async () => {
      const { code, done } = await changePriceAction(asked).catch(() => ({
        code: "unavailable" as const,
        done: false,
      }));
      running.current = false;
      startTransition(() => {
        setBusy(false);
        setAnswer({ text: t(`catalog.notice.${code}`), done });
        // A refused amount stays in its field, to correct it.
        if (done) close(asked.id);
      });
    });
  }

  const button = (
    label: string,
    row: PriceRow,
    press: () => void,
    style = "button button--ghost",
  ) => (
    <button
      type="button"
      className={style}
      aria-label={`${label}: ${row.product}, ${row.variant}`}
      aria-disabled={busy}
      onClick={press}
    >
      {label}
    </button>
  );
  const cancel = (row: PriceRow) => (
    <button type="button" className="button button--ghost" onClick={() => close(row.id)}>
      {t("catalog.table.cancel")}
    </button>
  );
  const escapes = (row: PriceRow) => ({
    onKeyDown: (event: { key: string }) => {
      if (event.key === "Escape") close(row.id);
    },
  });

  function rowOf(row: PriceRow) {
    const form = open?.id === row.id ? open.form : undefined;
    const amountForm = `${id}${row.id}`;
    const at = { id: row.id, list: row.list, variant: row.variantId, seen: row.seen };
    return [
      <tr
        key={row.id}
        data-price={row.id}
        data-withdrawn={row.withdrawn || undefined}
        data-open={form ? "" : undefined}
      >
        <td data-label={t("catalog.table.product")}>{row.product}</td>
        <td data-label={t("catalog.table.variant")}>{row.variant}</td>
        <td data-label={t("catalog.table.use")}>
          {row.use}
          {row.article ? <small>{row.article}</small> : null}
        </td>
        <td data-label={t("catalog.table.price")} className="price-table__amount">
          {form === "amount" ? (
            <form
              id={amountForm}
              {...escapes(row)}
              onSubmit={(event) => {
                event.preventDefault();
                const amount = String(new FormData(event.currentTarget).get("amount"));
                send({ do: "amount", ...at, amount });
              }}
            >
              <input
                // biome-ignore lint/a11y/noAutofocus: the person has just opened this field
                autoFocus
                className="field__input"
                name="amount"
                aria-label={`${t("catalog.table.newPrice")}: ${row.product}, ${row.variant}`}
                autoComplete="off"
                inputMode="decimal"
                maxLength={16}
                required
                defaultValue={row.amount}
                onFocus={(event) => event.currentTarget.select()}
              />
              <small>{t("catalog.table.now", { amount: row.amount })}</small>
            </form>
          ) : (
            <>
              <strong>{row.amount}</strong>
              {row.tax ? <small>{row.tax}</small> : null}
            </>
          )}
        </td>
        <td data-label={t("catalog.table.state")}>
          <span className={`badge badge--${row.withdrawn ? "gray" : "green"}`}>
            {t(row.withdrawn ? "catalog.table.withdrawn" : "catalog.table.sale")}
          </span>
        </td>
        {change || withdraw ? (
          <td>
            <div className="price-table__actions">
              {/* The keys keep "change" and "save" two buttons: one that turned into the other
                  would send the form with the press that opened it. */}
              {form === "amount" ? (
                <Fragment key="form">
                  <button
                    type="submit"
                    form={amountForm}
                    className="button button--primary"
                    aria-disabled={busy}
                  >
                    {t("catalog.table.save")}
                  </button>
                  {cancel(row)}
                </Fragment>
              ) : row.withdrawn ? (
                change && withdraw ? (
                  button(
                    t("catalog.table.restore"),
                    row,
                    () => send({ do: "restore", ...at }),
                    "button",
                  )
                ) : null
              ) : (
                <>
                  {change
                    ? button(
                        t("catalog.table.change"),
                        row,
                        () => setOpen({ id: row.id, form: "amount" }),
                        "button",
                      )
                    : null}
                  {withdraw && !row.linked && kinds.length > 0
                    ? button(t("catalog.table.link"), row, () =>
                        setOpen({ id: row.id, form: "link" }),
                      )
                    : null}
                  {withdraw
                    ? button(t("catalog.table.withdraw"), row, () =>
                        send({ do: "withdraw", ...at }),
                      )
                    : null}
                </>
              )}
            </div>
          </td>
        ) : null}
      </tr>,
      form === "link" ? (
        <tr key={`${row.id}link`} data-open="" {...escapes(row)}>
          <td colSpan={6}>
            <LinkForm
              locale={locale}
              kinds={kinds}
              busy={busy}
              cancel={cancel(row)}
              link={(kind, item) => send({ do: "link", ...at, kind, item })}
            />
          </td>
        </tr>
      ) : null,
    ];
  }

  return (
    <div className="price-table" ref={table}>
      <div className="price-table__tools">
        <div className="price-table__search">
          <Icon name="search" size={16} />
          <input
            className="field__input"
            type="search"
            aria-label={t("catalog.table.search")}
            placeholder={t("catalog.table.search")}
            autoComplete="off"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <fieldset>
          <legend className="visually-hidden">{t("catalog.table.state")}</legend>
          {SHOWN.map((which) => (
            <button
              key={which}
              type="button"
              className="button"
              aria-pressed={shown === which}
              onClick={() => setShown(which)}
            >
              {t(`catalog.table.show.${which}`)} {count(which)}
            </button>
          ))}
        </fieldset>
      </div>
      <p
        className={answer?.done === false ? "form__error" : "form__notice"}
        role={answer?.done === false ? "alert" : "status"}
        data-answer=""
        tabIndex={-1}
      >
        {answer?.text}
      </p>
      {found.map(({ id: list, name, detail, rows }) => {
        const visible = rows.filter((row) => fits(row, shown));
        return (
          <section key={list} aria-labelledby={`${id}${list}`}>
            <h2 className="room__heading" id={`${id}${list}`}>
              {name} <small>{detail}</small>
            </h2>
            {visible.length === 0 ? (
              <p className="room__text">{t("catalog.table.empty")}</p>
            ) : (
              <table aria-labelledby={`${id}${list}`}>
                <thead>
                  <tr>
                    <th scope="col">{t("catalog.table.product")}</th>
                    <th scope="col">{t("catalog.table.variant")}</th>
                    <th scope="col">{t("catalog.table.use")}</th>
                    <th scope="col" className="price-table__amount">
                      {t("catalog.table.price")}
                    </th>
                    <th scope="col">{t("catalog.table.state")}</th>
                    {change || withdraw ? (
                      <th scope="col">
                        <span className="visually-hidden">{t("catalog.table.actions")}</span>
                      </th>
                    ) : null}
                  </tr>
                </thead>
                <tbody>{visible.map(rowOf)}</tbody>
              </table>
            )}
          </section>
        );
      })}
      <p className="field__hint">{t("catalog.table.hint")}</p>
    </div>
  );
}

/** Which article a price is for, in the words of the signed card. */
function LinkForm({
  locale,
  kinds,
  busy,
  cancel,
  link,
}: {
  locale: Locale;
  kinds: readonly PricedKind[];
  busy: boolean;
  cancel: React.ReactNode;
  link: (kind: string, item: LineItem) => void;
}) {
  const t = translator(locale);
  const id = useId();
  const [key, setKey] = useState(kinds[0]?.key ?? "");
  const fields = kinds.find((kind) => kind.key === key)?.item ?? [];
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const item = fields.map(({ key: field, values }) => {
      const given = String(form.get(field));
      return [field, values ? given : Number(given)];
    });
    link(key, Object.fromEntries(item));
  }
  return (
    <form className="price-table__link" onSubmit={submit}>
      <div className="field">
        <label className="field__label" htmlFor={id}>
          {t("catalog.table.kind")}
        </label>
        <select
          id={id}
          // biome-ignore lint/a11y/noAutofocus: the person has just opened this form
          autoFocus
          className="field__input"
          value={key}
          onChange={(event) => setKey(event.target.value)}
        >
          {kinds.map((kind) => (
            <option key={kind.key} value={kind.key}>
              {kind.name?.[locale]}
            </option>
          ))}
        </select>
      </div>
      {fields.map(({ key: field, name, values, min, max, ranges }) => (
        <div className="field" key={`${key}.${field}`}>
          <label className="field__label" htmlFor={id + field}>
            {name[locale]}
          </label>
          {values ? (
            <select id={id + field} name={field} className="field__input">
              {Object.entries(values).map(([value, label]) => (
                <option key={value} value={value}>
                  {label[locale]}
                </option>
              ))}
            </select>
          ) : (
            <input
              id={id + field}
              name={field}
              className="field__input"
              type="number"
              inputMode="numeric"
              autoComplete="off"
              required
              step={1}
              min={min}
              max={max}
              placeholder={
                ranges?.map((range) => `${range.min}–${range.max}`).join(", ") ?? `${min}–${max}`
              }
            />
          )}
        </div>
      ))}
      <div className="price-table__actions">
        <button type="submit" className="button button--primary" aria-disabled={busy}>
          {t("catalog.table.link")}
        </button>
        {cancel}
      </div>
      <p className="field__hint">{t("catalog.table.linkHint")}</p>
    </form>
  );
}
