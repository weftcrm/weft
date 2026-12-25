// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { DocumentList } from "@weft/core";
import { Submit } from "../../ui/submit";

/** The supplier documents of an order that the shop has checked: prepare one, open one, give its link. */
export function SupplierSheets({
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
  const at = (moment: string) => {
    const [day = "", hour = ""] = moment.split(" ");
    return `${it ? day.split("-").reverse().join("/") : day} ${hour}`;
  };
  const { suppliers = null, documents = [] } = view.supplier ?? {};
  if (!suppliers && !documents.length) return null;
  const standing = view.checks.find((check) => check.current);
  const lines = [...new Map(view.parts.map((part) => [part.line, part.position]))];
  const ready = view.open && view.order === order && standing && suppliers;
  const hidden = (mode: string, id: string) => (
    <>
      <input type="hidden" name="quote" value={quote} />
      <input type="hidden" name="order" value={order} />
      <input type="hidden" name="mode" value={mode} />
      <input type="hidden" name="id" value={id} />
    </>
  );
  return (
    <div data-supplier-sheets="">
      <h3 className="room__heading">{say("Documento per il fornitore", "Supplier document")}</h3>
      <p className="field__hint">
        {say(
          "Il fornitore riceve solo che cosa produrre per una riga, con un riferimento: mai il cliente, il numero d’ordine, il prezzo o le note del negozio.",
          "The supplier receives only what to make for one line, with a reference: never the customer, the order number, the price or the notes of the shop.",
        )}
      </p>
      {!ready ? (
        suppliers && view.open && !standing ? (
          <p role="status">
            {say(
              "Serve prima la verifica del negozio sull’ordine com’è ora.",
              "The shop must check the order as it is now first.",
            )}
          </p>
        ) : null
      ) : suppliers.length ? (
        <form className="form" action={send}>
          {hidden("supplier", standing.id)}
          <label className="field">
            <span className="field__label">{say("Riga", "Line")}</span>
            <select className="field__input" name="shopLine" required>
              {lines.map(([line, position]) => (
                <option key={line} value={line}>
                  {say("Riga", "Line")} {position}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field__label">{say("Fornitore", "Supplier")}</span>
            <select className="field__input" name="supplier" required>
              {suppliers.map((supplier) => (
                <option key={supplier}>{supplier}</option>
              ))}
            </select>
          </label>
          <div className="quote-actions">
            <Submit label={say("Anteprima per il fornitore", "Preview the supplier document")} />
          </div>
        </form>
      ) : (
        <p role="status">
          {say(
            "Il titolare deve prima approvare i codici dei fornitori nelle impostazioni dei link.",
            "The owner must approve the supplier codes in the link settings first.",
          )}
        </p>
      )}
      {documents.length ? (
        <ul>
          {documents.map((one) => (
            <li key={one.id}>
              {say("Riga", "Line")} {one.position} · {one.supplier} · {say("versione", "version")}{" "}
              {one.version} · {at(one.at)} ·{" "}
              <strong>
                {one.current
                  ? say("attuale", "current")
                  : say("non più attuale", "no longer current")}
              </strong>
              {one.same === null
                ? null
                : ` · ${say("stesso contenuto della versione", "same content as version")} ${one.same}`}
              <br />
              {say("Riferimento", "Reference")} <code>{one.reference}</code>
              {one.until ? (
                <>
                  <br />
                  {say("Link aperto fino al", "Link open until")} {at(one.until)}
                </>
              ) : null}
              <div className="quote-actions">
                <form action={send}>
                  {hidden("original", one.id)}
                  <Submit label={say("Apri il documento", "Open the document")} />
                </form>
                {one.open ? (
                  <form action={send}>
                    {hidden("link", one.id)}
                    <Submit
                      label={
                        one.until
                          ? say("Sostituisci il link", "Replace the link")
                          : say("Crea il link", "Create the link")
                      }
                    />
                  </form>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
