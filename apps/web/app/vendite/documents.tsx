// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { DocumentList } from "@weft/core";
import { useActionState } from "react";
import { Submit } from "../../ui/submit";
import { documentAction } from "./document-actions";

export function DocumentSettings({
  it,
  settings,
}: {
  it: boolean;
  settings: Record<string, unknown>;
}) {
  const [state, action] = useActionState(documentAction, {});
  return (
    <form className="room__section" action={action}>
      <input type="hidden" name="mode" value="settings" />
      <label className="field">
        {it ? "Documenti del plugin" : "Plugin documents"}
        <textarea
          name="settings"
          rows={10}
          required
          defaultValue={JSON.stringify(settings, null, 2)}
        />
      </label>
      <p className="field__hint">
        {it
          ? "Approva solo la versione e le righe per il fornitore già controllate. Salvando chiudi tutti i link di produzione."
          : "Approve only a reviewed version and supplier rows. Saving closes all production links."}
      </p>
      <Submit label={it ? "Salva configurazione" : "Save configuration"} />
      <p role="status">{state.message}</p>
    </form>
  );
}

export function Documents({
  quote,
  list,
  it,
  order,
  lines,
  accepted,
}: {
  quote: string;
  list: DocumentList;
  it: boolean;
  order?: string;
  lines?: string[];
  accepted?: boolean;
}) {
  const [state, action] = useActionState(documentAction, {});
  const hidden = <input type="hidden" name="quote" value={quote} />;
  if (!list.active && !list.originals.length) return null;
  return (
    <section className="room__section">
      <h2 className="room__heading">
        {order
          ? it
            ? "Documento d’ordine"
            : "Order document"
          : it
            ? "File per il fornitore"
            : "Supplier file"}
      </h2>
      {order ? (
        <>
          {list.active ? (
            <form action={action}>
              {hidden}
              <input type="hidden" name="order" value={order} />
              <input type="hidden" name="mode" value="preview" />
              <Submit label={it ? "Anteprima" : "Preview"} />
            </form>
          ) : null}
          {list.originals.map((id) => (
            <form key={id} action={action}>
              {hidden}
              <input type="hidden" name="mode" value="original" />
              <input type="hidden" name="id" value={id} />
              <Submit label={(it ? "Originale " : "Original ") + id} />
            </form>
          ))}
        </>
      ) : (
        <>
          {lines?.map((line, i) => (
            <form key={line} className="quote-actions" action={action}>
              {hidden}
              <input type="hidden" name="line" value={line} />
              <input type="hidden" name="mode" value="preview" />
              <label>
                {it ? "Riga" : "Line"} {i + 1} · {it ? "Fornitore" : "Supplier"}{" "}
                <select name="supplier" required>
                  {list.suppliers?.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
              <Submit label={it ? "Anteprima" : "Preview"} />
              {list.links
                .filter((l) => l.line === line)
                .map((l) => (
                  <span key={l.reference}>
                    {l.recipient} · {l.reference}
                  </span>
                ))}
            </form>
          ))}
          {list.links.length ? (
            <form action={action}>
              {hidden}
              <input type="hidden" name="mode" value="revoke" />
              <Submit label={it ? "Revoca tutti i link" : "Revoke all links"} />
            </form>
          ) : null}
        </>
      )}
      {state.message ? <p role="status">{state.message}</p> : null}
      {state.pdf ? (
        <a
          download="document.pdf"
          href={"data:application/pdf;base64," + state.pdf.replace(/\s/g, "")}
        >
          document.pdf
        </a>
      ) : null}
      {state.excluded?.length ? (
        <p>
          {it ? "Campi esclusi" : "Excluded fields"} · {state.excluded.join(", ")}
        </p>
      ) : null}
      {state.reference ? <p>{state.reference}</p> : null}
      {state.pendingIssue && (order || accepted) ? (
        <form action={action}>
          {hidden}
          <input type="hidden" name="mode" value="confirm" />
          <input type="hidden" name="id" value={state.id} />
          {!order ? <input type="hidden" name="line" value="supplier" /> : null}
          <Submit primary label={it ? "Conferma emissione" : "Confirm issue"} />
        </form>
      ) : null}
      {state.url ? <a href={state.url}>{state.url}</a> : null}
    </section>
  );
}
