// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Letter draft: destination, payer, preview of what leaves, sealed token.
// Free text counts as possible health data. The person saves the answer.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "../../../../i18n/locale";
import { consultLetter } from "../letter-assistant";

type View = Awaited<ReturnType<typeof consultLetter>>;

export function LetterAssistant({ quote, locale }: { quote: string; locale: Locale }) {
  const t = (it: string, en: string) => (locale === "it" ? it : en);
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const version = useRef(0);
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
    const result = await consultLetter(quote, data).catch(() => (op === "ask" ? undefined : null));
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
  return (
    <section className="record-assistant" aria-label={t("Bozza della lettera", "Letter draft")}>
      <details
        ref={panel}
        onToggle={(event) => {
          if (!event.currentTarget.open) return close();
          const data = new FormData();
          data.set("op", "open");
          void submit(data);
        }}
      >
        <summary>{t("Prepara la lettera", "Prepare the letter")}</summary>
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
            {view.turns.map((turn) =>
              turn.operation === "answer" ? (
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
                  <details>
                    <summary>{t("Cosa è stato inviato", "What was sent")}</summary>
                    <pre>{turn.prompt}</pre>
                  </details>
                </article>
              ) : null,
            )}
            <form action={submit}>
              {!view.enabled ? (
                <p>
                  {t(
                    "L'assistente è spento per questa scheda. Scrivi la lettera a mano.",
                    "The assistant is off for this record. Write the letter by hand.",
                  )}
                </p>
              ) : !view.providers.length ? (
                <p>
                  {t(
                    "Nessuna destinazione può ricevere un testo che può contenere dati sanitari. Servono il consenso sanitario del contatto, il suo consenso per il fornitore e una chiave aziendale UE abilitata. Scrivi la lettera a mano.",
                    "No destination can take text that may contain health data. It needs the contact's health consent, their consent for the provider and an EU company key with health on. Write the letter by hand.",
                  )}
                </p>
              ) : (
                <>
                  {view.providers.length === 1 ? (
                    <p>
                      <input type="hidden" name="revision" value={view.providers[0]?.revision} />
                      {t("Risponde", "Answered by")}:{" "}
                      {destination(view.providers[0] ?? { label: "", route: "" })}
                    </p>
                  ) : (
                    <label>
                      {t("Chi risponde", "Answered by")}
                      <select name="revision" required defaultValue="">
                        <option value="">{t("Scegli", "Choose")}</option>
                        {view.providers.map((p) => (
                          <option key={p.revision} value={p.revision}>
                            {destination(p)}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label>
                    {t("Richiesta di bozza", "Draft request")}
                    <textarea name="question" maxLength={4000} required />
                  </label>
                  <p>
                    {t(
                      "Il testo libero conta come possibile dato sanitario. Scegli destinazione e chi paga. Controlla cosa esce prima di inviare.",
                      "Free text counts as possible health data. Choose the destination and who pays. Review what leaves before sending.",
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
