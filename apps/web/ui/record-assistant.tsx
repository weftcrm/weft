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
  // The exact fields shown in the preview. Send reuses them with the preview's request ID.
  const draft = useRef<FormData | null>(null);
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
    const op = data.get("op");
    if (op === "preview") draft.current = data;
    // A lost response (a proxy error, a closed tab) cannot tell whether the
    // question left. It is uncertain, and nothing is resent.
    const result = await consult(contact, data).catch(() => (op === "ask" ? undefined : null));
    if (seq === version.current) {
      if (op === "ask" || !result?.preview) draft.current = null;
      setUncertain(result === undefined);
      setView(result ?? null);
      setBusy(false);
    }
  }
  function send() {
    const data = draft.current;
    if (!data || !view?.preview) return;
    const copy = new FormData();
    for (const [key, value] of data) copy.append(key, value);
    copy.set("op", "ask");
    copy.set("request", view.preview.request);
    copy.set("token", view.preview.token);
    void submit(copy);
  }
  const payer = (value: string) =>
    value === "subscription"
      ? t("Usa il tuo abbonamento personale.", "Uses your own subscription.")
      : value === "consumption"
        ? t(
            "Addebitato a consumo all'account dell'azienda presso il fornitore.",
            "Billed per use to the company's account with the provider.",
          )
        : t(
            "Pagato con la chiave dell'azienda presso il fornitore.",
            "Paid with the company's own key with the provider.",
          );
  const destination = (p: { label: string; route: string }) =>
    p.route === "direct"
      ? t("Chiave aziendale", "Company key") + " · " + p.label
      : p.route === "personal"
        ? t("Il tuo abbonamento", "Your subscription") + " · " + p.label
        : p.label;
  const uncertainText = t(
    "Esito sconosciuto. Il fornitore potrebbe aver ricevuto la domanda e la richiesta potrebbe essere già stata addebitata. Nessun nuovo invio automatico.",
    "Outcome unknown. The provider may have received the question and the request may already have incurred a charge. Weft will not retry automatically.",
  );
  const unansweredText = t(
    "Domanda inviata. Nessuna risposta utilizzabile. Nessun nuovo invio automatico.",
    "Question sent. No usable answer. Weft will not resend automatically.",
  );
  const notice = (state: string | null | undefined) =>
    state === "uncertain" || state === "send"
      ? uncertainText
      : state === "unanswered"
        ? unansweredText
        : state === "repeat"
          ? t(
              "Questa domanda è già stata inviata una volta. Weft non la invia di nuovo. Controlla la risposta o prepara una nuova domanda.",
              "This question was already sent once. Weft does not send it again. Check the answer or prepare a new question.",
            )
          : state === "busy"
            ? t(
                "Un'altra tua domanda è ancora in corso, oppure la chiave aziendale è occupata. Attendi e riprova con una nuova anteprima.",
                "Another question of yours is still running, or the company key is busy. Wait, then prepare a new preview.",
              )
            : state === "reconnect"
              ? t(
                  "Il tuo abbonamento è scollegato o scaduto. Apri Impostazioni › AI › Abbonamenti personali, collegalo di nuovo e poi chiedi ancora.",
                  "Your subscription is disconnected or expired. Open Settings › AI › Personal subscriptions, connect it again, then ask again.",
                )
              : null;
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
              ? uncertainText
              : t(
                  "Operazione non disponibile. La proposta può essere scaduta o i permessi o i dati possono essere cambiati. Riapri e verifica lo storico.",
                  "Unavailable. The suggestion may have expired or access or data may have changed. Reopen and check history.",
                )}
          </p>
        )}
        {view && (
          <fieldset disabled={busy}>
            {notice(view.outcome) && <p role="alert">{notice(view.outcome)}</p>}
            {!view.outcome && !view.preview && notice(view.pending?.state) && (
              <p role="status">
                {t("Ultima domanda su questa scheda: ", "Last question on this record: ")}
                {notice(view.pending?.state)}
              </p>
            )}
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
                    {turn.content.provider}
                    {turn.content.payer && " · " + payer(turn.content.payer)} ·{" "}
                    {t("Bozza da verificare", "Draft for review")}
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
                  {view.providers.length === 1 ? (
                    <p>
                      <input type="hidden" name="revision" value={view.providers[0]?.revision} />
                      {t("Risponde", "Answered by")}:{" "}
                      {destination(view.providers[0] ?? { label: "", route: "" })}
                    </p>
                  ) : (
                    <label>
                      {t("Chi risponde", "Answered by")}
                      <select
                        name="revision"
                        required
                        defaultValue={view.choice ?? ""}
                        key={view.choice ?? ""}
                      >
                        <option value="">{t("Scegli", "Choose")}</option>
                        {view.providers.map((p) => (
                          <option key={p.revision} value={p.revision}>
                            {destination(p)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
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
                  <button type="submit" className="button" name="op" value="preview">
                    {t("Controlla prima di inviare", "Review before sending")}
                  </button>
                </>
              )}
            </form>
            {view.preview && (
              <section aria-label={t("Anteprima dell'invio", "Sending preview")}>
                <p>
                  <strong>{t("Risponde", "Answered by")}:</strong> {destination(view.preview)}
                </p>
                <p>
                  <strong>{t("Chi paga", "Who pays")}:</strong> {payer(view.preview.payer)}
                </p>
                <details open>
                  <summary>{t("Cosa sarà inviato", "What will be sent")}</summary>
                  <pre>{view.preview.prompt}</pre>
                </details>
                <button type="button" className="button" onClick={send}>
                  {t("Invia una volta", "Send once")}
                </button>
              </section>
            )}
          </fieldset>
        )}
      </details>
    </section>
  );
}
