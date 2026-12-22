// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { consult } from "../app/contacts/assistant";
import type { Locale } from "../i18n/locale";

type View = Awaited<ReturnType<typeof consult>>;

export function RecordAssistant({ contact, locale }: { contact: string; locale: Locale }) {
  const t = (it: string, en: string) => (locale === "it" ? it : en);
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const version = useRef(0);
  const panel = useRef<HTMLDetailsElement>(null);
  const close = useCallback(() => {
    if (panel.current) panel.current.open = false;
    version.current++;
    setBusy(false);
    setView(undefined);
  }, []);
  useEffect(() => {
    const hide = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", hide);
    const expiry = Math.min(...(view?.turns.map((turn) => Date.parse(turn.expires)) ?? []));
    const timer = Number.isFinite(expiry)
      ? setTimeout(close, Math.min(2147483647, Math.max(0, expiry - Date.now())))
      : undefined;
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [view, close]);
  async function submit(data: FormData) {
    if (busy) return;
    const seq = ++version.current;
    setBusy(true);
    data.set("stamp", view?.stamp ?? "");
    const result = await consult(contact, data).catch(() => null);
    if (seq === version.current) {
      setUncertain(!result && data.get("op") === "ask");
      setView(result);
      setBusy(false);
    }
  }
  const noSource = t("Nessuna fonte aziendale.", "No company source.");
  return (
    <section className="record-assistant" aria-label={t("Assistente scheda", "Record assistant")}>
      <details
        ref={panel}
        onToggle={(event) => {
          if (!event.currentTarget.open) return close();
          const data = new FormData();
          data.set("op", "open");
          void submit(data);
        }}
      >
        <summary>{t("Assistente scheda", "Record assistant")}</summary>
        {busy && <p role="status">{t("In corso…", "Working…")}</p>}
        {view === null && (
          <p role="alert">
            {uncertain
              ? t(
                  "Risposta non disponibile. La richiesta potrebbe essere già stata addebitata. Nessun nuovo invio automatico.",
                  "No answer available. The request may already have incurred a charge. Weft will not retry automatically.",
                )
              : t(
                  "Operazione non disponibile. La proposta può essere scaduta o i permessi o i dati possono essere cambiati. Riapri e verifica lo storico.",
                  "Unavailable. The suggestion may have expired or access or data may have changed. Reopen and check history.",
                )}
          </p>
        )}
        {view && (
          <fieldset disabled={busy}>
            {view.fact && (
              <form action={submit}>
                <input type="hidden" name="fact" value={view.fact} />
                <p role="status">{t("Chiamata registrata.", "Call logged.")}</p>
                <button type="submit" className="button" name="op" value="undo">
                  {t("Annulla chiamata", "Undo call")}
                </button>
              </form>
            )}
            {view.undone && <p role="status">{t("Chiamata annullata.", "Call cancelled.")}</p>}
            {view.canCall && (
              <form action={submit}>
                <label>
                  {t("Chiamata di verifica · ora della sede", "Follow-up call · site time")}
                  <input name="time" type="datetime-local" required defaultValue={view.suggested} />
                </label>
                <div className="record-assistant__actions">
                  <button type="submit" className="button" name="op" value="request">
                    {t("Registra chiamata", "Log call")}
                  </button>
                  <button type="submit" className="button" name="op" value="suggest" formNoValidate>
                    {t("Suggerisci un orario", "Suggest a time")}
                  </button>
                </div>
              </form>
            )}
            {view.turns.map((turn) =>
              turn.operation === "stale" ? (
                <p key={turn.id} role="status">
                  {t(
                    "Proposta non più valida. I permessi o i dati sono cambiati.",
                    "Suggestion no longer valid. Access or data changed.",
                  )}
                </p>
              ) : turn.operation === "suggest" ? (
                <form key={turn.id} action={submit}>
                  <input type="hidden" name="id" value={turn.id} />
                  <strong>{t("Proposta · ora della sede", "Suggestion · site time")}</strong>
                  <p>
                    {turn.content.title} · {turn.content.time.replace("T", " ")}
                  </p>
                  <button type="submit" className="button" name="op" value="confirm">
                    {t("Conferma chiamata", "Confirm call")}
                  </button>
                </form>
              ) : (
                <article key={turn.id}>
                  <strong>
                    <bdi>{turn.content.question}</bdi>
                  </strong>
                  <p>
                    {turn.content.provider} · {t("Bozza da verificare", "Draft for review")}
                  </p>
                  <blockquote dir="auto">{turn.content.answer}</blockquote>
                  {turn.content.source ? (
                    <a href={"/knowledge?ref=" + turn.content.source}>
                      {t("Fonte", "Source")} · <bdi>{turn.title}</bdi>
                    </a>
                  ) : (
                    <p>{noSource}</p>
                  )}
                  <details>
                    <summary>{t("Cosa è stato inviato", "What was sent")}</summary>
                    <pre>{turn.prompt}</pre>
                  </details>
                </article>
              ),
            )}
            <form action={submit}>
              <label>
                {t("Conoscenza aziendale", "Company knowledge")}
                <input type="search" name="query" maxLength={200} required />
              </label>
              <button type="submit" className="button" name="op" value="search">
                {t("Cerca localmente", "Search locally")}
              </button>
            </form>
            {view.sources?.length === 0 && <p role="status">{noSource}</p>}
            <form action={submit}>
              {view.sources?.map((s) => (
                <details key={s.revision}>
                  <summary>
                    <bdi>{s.title}</bdi>
                  </summary>
                  <blockquote dir="auto">{s.body}</blockquote>
                  <a href={"/knowledge?ref=" + s.revision}>{t("Apri fonte", "Open source")}</a>
                  {view.providers.length > 0 && (
                    <label>
                      <input type="radio" name="source" value={s.revision} />
                      {t("Includi questa fonte", "Include this source")}
                    </label>
                  )}
                </details>
              ))}
              {!view.providers.length ? (
                <p>
                  {t(
                    "AI non configurata o non abilitata per il tuo ruolo. La ricerca resta disponibile.",
                    "AI is not configured or enabled for your role. Local search remains available.",
                  )}
                </p>
              ) : (
                <>
                  {!!view.sources?.length && (
                    <label>
                      <input type="radio" name="source" value="" defaultChecked />
                      {t("Senza fonte", "No source")}
                    </label>
                  )}
                  <label>
                    {t("Fornitore", "Provider")}
                    <select name="revision" required defaultValue="">
                      <option value="">{t("Scegli", "Choose")}</option>
                      {view.providers.map((p) => (
                        <option key={p.revision} value={p.revision}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p>
                    {t(
                      "I messaggi in arrivo sono inizialmente classificati come incerti. Puoi selezionarli solo dopo che qualcuno li ha classificati come operativi, privati o riservati.",
                      "Incoming messages start as uncertain. You can select them only after someone labels them operational, private or restricted.",
                    )}
                  </p>
                  {!!view.texts.length && (
                    <details>
                      <summary>
                        {t("Scegli testi da riassumere", "Choose texts to summarise")}
                      </summary>
                      {view.texts.map((item) => (
                        <div key={item.id}>
                          <blockquote dir="auto">{item.text}</blockquote>
                          <label>
                            <input type="checkbox" name="selected" value={item.id} />
                            {item.kind === "note"
                              ? t("Includi nota", "Include note")
                              : item.kind === "message"
                                ? t("Includi messaggio", "Include message")
                                : t("Includi trascrizione", "Include transcript")}
                          </label>
                        </div>
                      ))}
                    </details>
                  )}
                  <label>
                    {t("Domanda o richiesta di bozza", "Question or draft request")}
                    <textarea name="question" maxLength={4000} required />
                  </label>
                  <p>
                    {t(
                      "Invii la domanda integrale, il tipo di contatto, i testi selezionati e la fonte scelta. Non inserire dati sanitari. Conversazione privata per",
                      "You send the full question, contact type, selected texts and the chosen source. Keep health data out. Private conversation for",
                    )}{" "}
                    {view.hours} h.
                  </p>
                  <button type="submit" className="button" name="op" value="ask">
                    {t("Chiedi", "Ask")}
                  </button>
                </>
              )}
            </form>
          </fieldset>
        )}
      </details>
    </section>
  );
}
