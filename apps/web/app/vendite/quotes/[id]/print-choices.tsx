// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import type { Locale } from "../../../../i18n/locale";
import { translator } from "../../../../i18n/translate";

interface Pair {
  turn: string;
  confirmed: number;
  pages: number;
  left?: string;
  right?: string;
  scan: string;
  size: number;
  repeated?: number | null;
}
type Operation = "reset" | "start" | "next" | "back" | "accept";

export function PaperReview({
  children,
  locale,
  quote,
  revision,
  choices,
  enabled,
}: {
  children: ReactNode;
  locale: Locale;
  quote: string;
  revision: string;
  choices: { id: string; label: string }[];
  enabled: boolean;
}) {
  const t = translator(locale);
  const container = useRef<HTMLDivElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const queue = useRef(Promise.resolve());
  const [print, setPrint] = useState("");
  const [pair, setPair] = useState<Pair>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [attested, setAttested] = useState(false);
  const [ready, setReady] = useState(false);
  const [rotations, setRotations] = useState(0);
  const [side, setSide] = useState(0);
  const [large, setLarge] = useState(false);
  const detail = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  const images = useRef<HTMLDivElement>(null);
  const selection = choices.find((choice) => choice.id === print);
  const labels = [t("quotes.review.print"), t("quotes.review.scan")];
  const name = file.current?.files?.[0]?.name ?? "";
  const page = (pair?.confirmed ?? 0) + 1;

  function request(op: Operation, selected = print, scan?: File, reason = "") {
    const current = ++generation.current;
    const turn = pair?.turn ?? "";
    detail.current?.close();
    setPair(undefined);
    setAttested(false);
    setReady(false);
    setRotations(0);
    setMessage(reason);
    setBusy(true);
    // Serialize replacements so a slow upload cannot displace the new one.
    // The generation check also discards obsolete responses and decodes.
    queue.current = queue.current
      .then(async () => {
        if (current !== generation.current) return;
        const body = new FormData();
        if (scan) body.append("file", scan);
        const response = await fetch(`/vendite/quotes/${quote}/accept`, {
          method: "POST",
          cache: "no-store",
          redirect: "error",
          headers: {
            "x-weft-review": op,
            "x-weft-turn": turn,
            "x-weft-print": selected,
            ...(op === "accept" && attested ? { "x-weft-confirm": turn } : {}),
          },
          body,
        });
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (current !== generation.current) return;
        if (op === "accept" && result.code === "accepted") {
          window.location.assign(`/vendite/quotes/${quote}?code=accepted`);
          return;
        }
        if (result.code === "sheet") {
          setMessage(
            t("quotes.review.unreadable", {
              page: op === "start" ? 1 : op === "back" ? page - 1 : page + 1,
            }),
          );
        } else if (result.code) {
          if (op === "accept")
            window.location.assign(
              `/vendite/quotes/${quote}?code=${encodeURIComponent(result.code)}`,
            );
          else if (result.code === "reprint_required")
            setMessage(t("quotes.notice.reprint_required"));
          else setMessage(t("quotes.review.error"));
        } else if (result.scans) setMessage(t("quotes.review.count", result));
        else if (result.turn) setPair(result);
        else if (!result.reset) throw new Error();
        setBusy(false);
      })
      .catch(() => {
        if (current === generation.current) {
          setMessage(t("quotes.review.error"));
          setBusy(false);
        }
      });
  }
  function select(id: string, scan: File | undefined) {
    setPrint(id);
    request(id && scan ? "start" : "reset", id, id ? scan : undefined);
  }
  function clear() {
    if (file.current) file.current.value = "";
    for (const radio of container.current?.querySelectorAll<HTMLInputElement>(
      "input[type=radio][name=print]",
    ) ?? [])
      radio.checked = false;
    select("", undefined);
  }

  const restoreSelection = useEffectEvent(clear);
  const unreadable = useEffectEvent(() =>
    request("reset", print, undefined, t("quotes.review.unreadable", { page })),
  );
  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (event.persisted && enabled) restoreSelection();
    }
    window.addEventListener("pageshow", restore);
    return () => {
      generation.current++;
      window.removeEventListener("pageshow", restore);
    };
  }, [enabled]);
  useEffect(() => {
    if (message) notice.current?.focus();
    if (!pair) return;
    heading.current?.focus();
    if (pair.confirmed === pair.pages) return;
    const token = generation.current;
    const nodes = Array.from(images.current?.querySelectorAll("img") ?? []);
    if (nodes.length !== 2) return;
    Promise.all(nodes.map((img) => img.decode()))
      .then(() => {
        if (token === generation.current) setReady(true);
      })
      .catch(() => {
        if (token === generation.current) unreadable();
      });
  }, [pair, message]);

  if (!enabled) return children;
  const blocked = busy || !ready;
  const stop = () => request("reset", print, undefined, t("quotes.review.stop", { page }));
  const image = side === 0 ? pair?.left : pair?.right;
  return (
    <div
      className="paper-review"
      ref={container}
      onChange={(event) => {
        const target = event.target;
        if (
          target instanceof HTMLInputElement &&
          target.type === "radio" &&
          target.name === "print"
        )
          select(target.value, file.current?.files?.[0]);
      }}
    >
      {children}
      <section className="room__section" id="accept-sheet" aria-busy={busy}>
        <h2 className="room__heading">{t("quotes.review.title")}</h2>
        <noscript>{t("quotes.review.script")}</noscript>
        <p className="room__text">
          {revision} ·{" "}
          {selection?.label ?? (
            <a href="#prints">{t(choices.length ? "quotes.sheet.choose" : "quotes.review.need")}</a>
          )}
        </p>
        <div className="field">
          <label className="field__label" htmlFor="signed-sheet">
            {t("quotes.sheet")}
          </label>
          <input
            ref={file}
            id="signed-sheet"
            className="field__input"
            type="file"
            name="file"
            required
            accept="application/pdf,image/jpeg,image/png"
            aria-describedby="sheet-hint"
            disabled={!selection}
            onClick={(event) => {
              if (event.currentTarget.value) {
                event.currentTarget.value = "";
                select(print, undefined);
              }
            }}
            onChange={(event) => select(print, event.currentTarget.files?.[0])}
          />
          <p id="sheet-hint" className="field__hint">
            {t("quotes.sheet.hint")}
          </p>
        </div>
        <button
          type="button"
          className="button"
          onClick={() => {
            clear();
            container.current
              ?.querySelector<HTMLInputElement>("input[type=radio]:enabled")
              ?.focus();
          }}
        >
          {t("quotes.review.reset")}
        </button>
        {busy && !message ? <p role="status">{t("quotes.review.loading")}</p> : null}
        {message ? (
          <p className="form__error" role="alert" ref={notice} tabIndex={-1}>
            {message}
          </p>
        ) : null}
        {pair && selection ? (
          pair.confirmed === pair.pages ? (
            <div>
              <h3 tabIndex={-1} ref={heading}>
                {t("quotes.review.summary")}
              </h3>
              <p>
                {revision} · {selection.label}
              </p>
              <p>
                {name} · {pair.size} B · SHA-256 <code>{pair.scan.slice(0, 12)}</code>
              </p>
              <label className="field__label">
                <input
                  type="checkbox"
                  autoComplete="off"
                  checked={attested}
                  onChange={(e) => setAttested(e.target.checked)}
                />{" "}
                {t("quotes.review.attest", {
                  file: name,
                  pages: pair.pages,
                  print: selection.label,
                })}
              </label>
              <div className="quote-actions">
                <button type="button" className="button" onClick={() => request("back")}>
                  {t("quotes.review.return")}
                </button>
                <button
                  type="button"
                  className="button button--primary"
                  disabled={!attested || busy}
                  onClick={() => request("accept")}
                >
                  {t("quotes.accept")}
                </button>
              </div>
            </div>
          ) : (
            <div key={pair.turn}>
              <h3 tabIndex={-1} ref={heading}>
                {t("quotes.review.pair", { page, pages: pair.pages, confirmed: pair.confirmed })}
              </h3>
              <p className="field__hint">{t("quotes.review.guide")}</p>
              {pair.repeated ? (
                <p className="form__error" role="alert">
                  {t("quotes.review.repeated", { page, previous: pair.repeated })}
                </p>
              ) : null}
              <div className="quote-actions">
                <button
                  type="button"
                  className="button"
                  disabled={blocked}
                  onClick={() => {
                    setSide(0);
                    setLarge(false);
                    detail.current?.showModal();
                  }}
                >
                  {t("quotes.review.zoom")}
                </button>
                <button
                  type="button"
                  className="button"
                  disabled={blocked}
                  onClick={() => setRotations((rotations + 1) % 4)}
                >
                  {t("quotes.review.rotate")}
                </button>
              </div>
              <div className="paper-review__pages" ref={images}>
                {[pair.left, pair.right].map((src, i) => (
                  <figure key={labels[i]}>
                    <figcaption>
                      {labels[i]} · {page}
                    </figcaption>
                    <img
                      src={src}
                      alt={`${labels[i]} ${page}`}
                      style={{ rotate: `${i * rotations * 90}deg` }}
                    />
                  </figure>
                ))}
              </div>
              <div className="quote-actions">
                <button
                  type="button"
                  className="button"
                  disabled={page === 1}
                  onClick={() => request("back")}
                >
                  {t("quotes.review.back")}
                </button>
                <button type="button" className="button" onClick={stop}>
                  {t("quotes.review.doubt")}
                </button>
                <button type="button" className="button" onClick={stop}>
                  {t("quotes.review.different")}
                </button>
                <button
                  type="button"
                  className="button button--primary"
                  disabled={blocked || !!pair.repeated}
                  onClick={(e) => {
                    if (e.detail > 1 && (e.nativeEvent as PointerEvent).pointerType === "mouse")
                      return;
                    request("next");
                  }}
                >
                  {t(page === pair.pages ? "quotes.review.last" : "quotes.review.next")}
                </button>
              </div>
              <dialog
                className="paper-review__detail"
                ref={detail}
                aria-label={t("quotes.review.zoom")}
              >
                <div className="quote-actions">
                  {labels.map((label, i) => (
                    <button
                      type="button"
                      key={label}
                      className="button"
                      aria-pressed={side === i}
                      onClick={() => setSide(i)}
                    >
                      {label}
                    </button>
                  ))}
                  <button type="button" className="button" onClick={() => setLarge(!large)}>
                    Zoom {large ? "−" : "+"}
                  </button>
                  <button type="button" className="button" onClick={() => detail.current?.close()}>
                    {t("quotes.review.close")}
                  </button>
                </div>
                <section
                  className="paper-review__viewport"
                  /* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scrolling in the enlarged view. */
                  tabIndex={0}
                  aria-label={t("quotes.review.zoom")}
                >
                  <img
                    src={image}
                    alt={`${labels[side]} ${page}`}
                    className={large ? "paper-review__large" : ""}
                    style={{
                      rotate: `${side * rotations * 90}deg`,
                      ...(side && rotations % 2 ? { aspectRatio: "1", objectFit: "contain" } : {}),
                    }}
                  />
                </section>
              </dialog>
            </div>
          )
        ) : null}
      </section>
    </div>
  );
}
