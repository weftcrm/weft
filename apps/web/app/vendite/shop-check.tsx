// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { DocumentList } from "@weft/core";
import { Submit } from "../../ui/submit";

/** "Checked by the shop" on an order: who and when, the production sheet, and its earlier versions. */
export function ShopCheck({
  view,
  quote,
  order,
  it,
  send,
}: {
  view: NonNullable<DocumentList["production"]>;
  quote: string;
  /** The revision on the page. */
  order: string;
  it: boolean;
  send: (form: FormData) => void;
}) {
  const say = (italian: string, english: string) => (it ? italian : english);
  const at = (moment: string | null) => {
    const [day = "", hour = ""] = (moment ?? "").split(" ");
    return `${it ? day.split("-").reverse().join("/") : day} ${hour}`;
  };
  const [last] = view.checks;
  const standing = view.checks.find((check) => check.current);
  const issued = view.checks.flatMap(({ sheet, ...check }) => (sheet ? [{ sheet, check }] : []));
  const latest = view.order === order;
  const hidden = (mode: string, id?: string) => (
    <>
      <input type="hidden" name="quote" value={quote} />
      <input type="hidden" name="order" value={order} />
      <input type="hidden" name="mode" value={mode} />
      {id ? <input type="hidden" name="id" value={id} /> : null}
    </>
  );
  const form = (
    <form className="form" action={send}>
      {hidden("check")}
      <input type="hidden" name="after" value={standing?.id ?? ""} />
      <p className="field__hint" id="shop-notes">
        {say(
          "Le note vanno sul foglio stampato. Scrivi solo ciò che serve per produrre: non scrivere nome, codice fiscale o dati di salute del cliente.",
          "The notes go on the printed sheet. Write only what production needs: do not write the name, the tax code or health data of the customer.",
        )}
      </p>
      {view.parts.map(({ line, position, part, name }, i) => (
        <label className="field" key={`${line} ${part}`}>
          <span className="field__label">
            {say("Nota per la riga", "Note for line")} {position}
            {part === null ? "" : ` · ${name ? say(name.it, name.en) : part}`}
          </span>
          <textarea
            className="field__input"
            name={`note${i}`}
            rows={2}
            maxLength={500}
            aria-describedby="shop-notes"
            defaultValue={last?.notes.find((n) => n.line === line && n.part === part)?.text ?? ""}
          />
        </label>
      ))}
      <label>
        <input type="checkbox" required name="approve" />{" "}
        {say(
          "Ho controllato misure, parti e note di questo ordine.",
          "I checked the measures, the parts and the notes of this order.",
        )}
      </label>
      <div className="quote-actions">
        <Submit label={say("Verificato dal negozio", "Checked by the shop")} />
      </div>
    </form>
  );
  const why = view.ended
    ? say(
        "L’ordine è annullato o non ha più righe. I fogli emessi si leggono ancora, e non se ne emettono altri.",
        "The order is cancelled or has no lines any more. The issued sheets can still be read, and no new one is issued.",
      )
    : !view.open
      ? say(
          "Ora non si può verificare l’ordine né emettere un foglio: Vendite o il plugin dei documenti è spento, oppure nessuna riga ha dati per la produzione.",
          "The order cannot be checked and no sheet can be issued now: Sales or the documents plugin is off, or no line has data for production.",
        )
      : standing || !last
        ? null
        : last.withdrawnAt
          ? `${say("Verifica ritirata da", "Check withdrawn by")} ${last.withdrawnBy ?? "-"} · ${at(last.withdrawnAt)}.`
          : last.sheet
            ? say(
                "L’ordine è cambiato dopo il foglio: la versione emessa non è più quella attuale. Serve una nuova verifica.",
                "The order changed after the sheet: the issued version is no longer the current one. A new check is needed.",
              )
            : say(
                "L’ordine è cambiato dopo la verifica, che quindi non vale più. Serve una nuova verifica.",
                "The order changed after the check, so the check no longer stands. A new check is needed.",
              );
  return (
    <div data-shop-check={standing ? (standing.sheet ? "issued" : "checked") : "open"}>
      <h3 className="room__heading">{say("Foglio di produzione", "Production sheet")}</h3>
      {why ? <p role="status">{why}</p> : null}
      {standing ? (
        <p>
          <strong>{say("Verificato dal negozio", "Checked by the shop")}</strong> ·{" "}
          {standing.by ?? "-"} · {at(standing.at)}
        </p>
      ) : null}
      {view.open && latest && standing && !standing.sheet ? (
        <div className="quote-actions">
          <form action={send}>
            {hidden("production", standing.id)}
            <Submit
              label={say("Anteprima del foglio di produzione", "Preview the production sheet")}
            />
          </form>
          {/* A supplier already has a document from this check. */}
          {standing.used ? null : (
            <form action={send}>
              {hidden("uncheck", standing.id)}
              <Submit label={say("Ritira la verifica", "Withdraw the check")} />
            </form>
          )}
        </div>
      ) : null}
      {!view.open ||
      !latest ||
      (standing && !standing.sheet && !standing.used) ? null : view.waits ? (
        <p>
          {say(
            "Completa prima le parti aperte per la produzione.",
            "Complete the parts that are open for production first.",
          )}
        </p>
      ) : standing ? (
        <details>
          <summary>{say("Prepara una nuova versione", "Prepare a new version")}</summary>
          {form}
        </details>
      ) : (
        form
      )}
      {issued.length ? (
        <ul>
          {issued.map(({ sheet, check }) => (
            <li key={sheet.id}>
              {say("Versione", "Version")} {sheet.version} · {say("revisione", "revision")}{" "}
              {check.revision} · {at(sheet.at)} ·{" "}
              {check.current
                ? say("attuale", "current")
                : say("non più attuale", "no longer current")}
              <form action={send}>
                {hidden("original", sheet.id)}
                <Submit label={`${say("Apri la versione", "Open version")} ${sheet.version}`} />
              </form>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
