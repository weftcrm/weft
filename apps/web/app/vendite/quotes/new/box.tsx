// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { unstable_rethrow } from "next/navigation";
import { startTransition, useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../../../../i18n/locale";
import { translator } from "../../../../i18n/translate";
import type { BoxLine, BoxRequest, BoxView, UsedProposal } from "../../../../lib/quote-proposal";
import { Icon } from "../../../../ui/icon";
import { type SaveAnswer, saveProposalAction, showProposalAction } from "./actions";
import { ProposalUsed } from "./used";

type Choice = { readonly value: string; readonly label: string };
/** Long enough to type a number, short enough to read the total before the next field. */
const TYPING_MS = 350;

/**
 * The lines of a proposal before the save. Every amount and every word comes from the server; a
 * change asks for them again, and the save sends back the summaries that are on the page.
 */
export function ProposalBox({
  locale,
  request: opened,
  view: first,
  title: named,
  discount,
  deals,
  drafts,
}: {
  locale: Locale;
  request: BoxRequest;
  view: BoxView;
  title: string;
  /** Whether a new quote may have a discount of its own. */
  discount: boolean;
  deals: readonly Choice[];
  drafts: readonly Choice[];
}) {
  const t = translator(locale);
  const id = useId();
  const [request, setRequest] = useState(opened);
  const [view, setView] = useState(first);
  const [title, setTitle] = useState(named);
  const [deal, setDeal] = useState("");
  const [problem, setProblem] = useState<string>();
  const [used, setUsed] = useState<UsedProposal>();
  // The summaries on the page do not belong to the fields of the page yet.
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const turn = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const message = useRef<HTMLParagraphElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { lines } = request;

  useEffect(() => () => clearTimeout(timer.current), []);

  function change(next: BoxRequest, delay = TYPING_MS) {
    if (busy.current) return;
    const mine = ++turn.current;
    clearTimeout(timer.current);
    setRequest(next);
    setProblem(undefined);
    setStale(true);
    if (next.lines.length === 0) return;
    timer.current = setTimeout(async () => {
      const answer = await showProposalAction(next).catch(() => ({
        problem: t("quotes.proposal.unavailable"),
      }));
      // A later change has its own question.
      if (mine !== turn.current) return;
      if ("problem" in answer) return setProblem(answer.problem);
      setView(answer.view);
      setStale(false);
    }, delay);
  }
  const edit = (index: number, part: Partial<BoxLine>, delay?: number) =>
    change(
      { ...request, lines: lines.map((line, i) => (i === index ? { ...line, ...part } : line)) },
      delay,
    );
  function remove(index: number) {
    if (busy.current) return;
    setView({ ...view, lines: view.lines.filter((_, i) => i !== index) });
    change({ ...request, lines: lines.filter((_, i) => i !== index) }, 0);
    // The button that had the focus is gone.
    heading.current?.focus();
  }

  const seen = view.lines.flatMap((line) => (line.seen ? [line.seen] : []));
  const ready = !stale && lines.length > 0 && seen.length === lines.length;

  function save() {
    if (busy.current || !ready) return;
    busy.current = true;
    setSaving(true);
    setProblem(undefined);
    startTransition(async () => {
      let answer: SaveAnswer;
      try {
        answer = await saveProposalAction({
          ...request,
          title,
          dealId: deal,
          seen,
          total: view.seenTotal,
        });
      } catch (error) {
        // The way to the saved quote. Anything else is an answer that did not arrive.
        unstable_rethrow(error);
        answer = { problem: t("quotes.proposal.unavailable") };
      }
      if ("used" in answer) return setUsed(answer.used);
      busy.current = false;
      setSaving(false);
      setProblem(answer.problem);
      // The new summaries wait for the person. Nothing is sent again by itself.
      if (answer.view) setView(answer.view);
      requestAnimationFrame(() => message.current?.focus());
    });
  }

  const select = (
    key: string,
    label: string,
    value: string,
    options: readonly Choice[],
    pick: (value: string) => void,
  ) => (
    <div className="field">
      <label className="field__label" htmlFor={id + key}>
        {label}
      </label>
      <select
        id={id + key}
        className="field__input"
        value={value}
        onChange={(event) => pick(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
  const input = (
    key: string,
    label: string,
    value: string,
    maxLength: number,
    type: (value: string) => void,
    mode?: "numeric" | "decimal",
  ) => (
    <div className="field">
      <label className="field__label" htmlFor={id + key}>
        {label}
      </label>
      <input
        id={id + key}
        className="field__input"
        autoComplete="off"
        inputMode={mode}
        placeholder={mode === "decimal" ? "0" : undefined}
        maxLength={maxLength}
        value={value}
        onChange={(event) => type(event.target.value)}
      />
    </div>
  );

  if (used)
    return <ProposalUsed locale={locale} used={used} focus={(element) => element?.focus()} />;
  const open = drafts.filter(({ value }) => view.drafts.includes(value));
  return (
    <form
      className="proposal"
      aria-labelledby={`${id}heading`}
      aria-busy={saving}
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <header>
        <h2 id={`${id}heading`} ref={heading} tabIndex={-1}>
          <Icon name="package" size={18} />
          {t("quotes.proposal.heading")}
        </h2>
        <p>{t("quotes.proposal.unsaved")}</p>
      </header>
      {lines.length === 0 ? <p className="proposal__empty">{t("quotes.proposal.empty")}</p> : null}
      <ol>
        {lines.map((line, index) => {
          const shown = view.lines[index];
          const at = `${index}-`;
          if (!shown) return null;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: two lines of a proposal can be equal
            <li key={index} aria-labelledby={`${id}${at}name`}>
              <div className="proposal__line">
                <h3 id={`${id}${at}name`}>
                  <span className="visually-hidden">
                    {t("quotes.proposal.number", { line: String(index + 1) })}{" "}
                  </span>
                  {shown.name}
                </h3>
                <dl>
                  {shown.choices.map(({ name, value }) => (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
                {shown.problem || shown.open ? (
                  <p className="proposal__warning">
                    <Icon name="alert" size={15} />
                    <span>{shown.problem ?? t("quotes.proposal.open")}</span>
                  </p>
                ) : null}
                {shown.waiting.length > 0 && !shown.open ? (
                  <p className="proposal__warning">
                    <Icon name="alert" size={15} />
                    <span>{t("quotes.proposal.waiting", { parts: shown.waiting.join(", ") })}</span>
                  </p>
                ) : null}
                <div className="proposal__fields">
                  {view.categories.length > 0 &&
                    select(
                      `${at}category`,
                      t("quotes.category"),
                      line.category ?? shown.seen?.category ?? view.categories[0]?.value ?? "",
                      view.categories,
                      (category) => edit(index, { category }, 0),
                    )}
                  {input(
                    `${at}discount`,
                    t("quotes.discount.line"),
                    line.discount,
                    6,
                    (value) => edit(index, { discount: value }),
                    "decimal",
                  )}
                  {input(
                    `${at}quantity`,
                    t("quotes.line.quantity"),
                    line.quantity,
                    4,
                    (quantity) => edit(index, { quantity }),
                    "numeric",
                  )}
                </div>
              </div>
              <div className="proposal__price">
                {shown.price ? <strong>{shown.price}</strong> : null}
                {shown.unit ? <span>{shown.unit}</span> : null}
                {shown.seen ? (
                  <span
                    className={`badge ${shown.open || shown.waiting.length ? "badge--amber" : "badge--green"}`}
                  >
                    {t(
                      shown.open
                        ? "quotes.proposal.toComplete"
                        : shown.waiting.length
                          ? "quotes.proposal.afterSignature"
                          : "quotes.proposal.complete",
                    )}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="button button--ghost"
                  aria-describedby={`${id}${at}name`}
                  onClick={() => remove(index)}
                >
                  {t("quotes.line.remove")}
                </button>
              </div>
            </li>
          );
        })}
      </ol>
      <div className="proposal__fields proposal__quote">
        {open.length > 0
          ? select(
              "target",
              t("quotes.proposal.target"),
              request.quoteId,
              [{ value: "", label: t("quotes.proposal.title") }, ...open],
              (quoteId) => change({ ...request, quoteId }, 0),
            )
          : null}
        {request.quoteId ? null : (
          <>
            {input("title", t("quotes.titleField"), title, 80, setTitle)}
            {deals.length > 0
              ? select(
                  "deal",
                  t("quotes.deal.field"),
                  deal,
                  [{ value: "", label: t("quotes.deal.none") }, ...deals],
                  setDeal,
                )
              : null}
            {discount
              ? input(
                  "discount",
                  t("quotes.discount.document"),
                  request.discount,
                  6,
                  (value) => change({ ...request, discount: value }),
                  "decimal",
                )
              : null}
          </>
        )}
        {open.length < drafts.length ? <p>{t("quotes.proposal.heldDrafts")}</p> : null}
      </div>
      {problem ? (
        <p className="form__error" role="alert" tabIndex={-1} ref={message}>
          {problem}
        </p>
      ) : null}
      <footer>
        <p role="status" data-stale={stale}>
          <strong>
            {t(view.draft ? "quotes.proposal.totalAfter" : "quotes.proposal.total")} {view.total}
          </strong>
          <span>{view.split}</span>
          {view.draft ? (
            <>
              <span>
                {t("quotes.proposal.totalBefore")} {view.draft.before}
              </span>
              <span>
                {t("quotes.proposal.lines")} {view.draft.lines}
              </span>
            </>
          ) : null}
        </p>
        <div>
          <a className="button button--ghost" href={`/contacts/${request.contactId}`}>
            {t("quotes.proposal.cancel")}
          </a>
          <button
            type="submit"
            className="button button--primary submit"
            aria-disabled={!ready || saving}
            aria-busy={saving}
          >
            {t(request.quoteId ? "quotes.proposal.addToDraft" : "quotes.proposal.save")}
          </button>
        </div>
      </footer>
    </form>
  );
}
