// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { DocumentList, documentSettings } from "@weft/core";
import { useActionState, useEffect, useEffectEvent, useState } from "react";
import { Input } from "../../ui/input";
import { Submit } from "../../ui/submit";
import { documentAction, documentStillOpen } from "./document-actions";

export function DocumentSettings({
  it,
  settings,
}: {
  it: boolean;
  settings: Awaited<ReturnType<typeof documentSettings>>;
}) {
  const [state, action] = useActionState(documentAction, {});
  const [generation, select] = useState(settings.generation ?? "");
  const selected = settings.available.find((p) => p.generation === generation);
  const fields = {
    company: it ? "Azienda" : "Company",
    address: it ? "Indirizzo" : "Address",
    privacyEmail: it ? "Email privacy" : "Privacy email",
    bank: it ? "Banca" : "Bank",
  };
  if (!settings.available.length && !settings.generation) return null;
  return (
    <form className="room__section" action={action} data-document-settings="">
      <input type="hidden" name="mode" value="settings" />
      <label className="field">
        <span className="field__label">{it ? "Documenti del plugin" : "Plugin documents"}</span>
        <select
          className="field__input"
          name="generation"
          value={generation}
          onChange={(event) => select(event.target.value)}
        >
          <option value="">{it ? "Disattivati" : "Disabled"}</option>
          {settings.available.map((p) => (
            <option key={p.generation} value={p.generation}>
              {p.plugin} · {p.version}
            </option>
          ))}
        </select>
      </label>
      {selected ? (
        <fieldset className="field" key={generation}>
          <legend className="field__label">
            {it ? "Dati per i documenti" : "Document details"}
          </legend>
          {Object.entries(fields).map(([name, label]) => (
            <Input
              key={name}
              name={name}
              label={label}
              type={name === "privacyEmail" ? "email" : "text"}
              required={false}
              autoComplete="off"
              maxLength={600}
              defaultValue={settings.company?.[name as keyof typeof fields] ?? ""}
            />
          ))}
          {selected.rows?.length ? (
            <>
              <label className="field">
                <span className="field__label">
                  {it ? "Codici fornitori, uno per riga" : "Supplier codes, one per line"}
                </span>
                <textarea
                  className="field__input"
                  name="suppliers"
                  rows={4}
                  required
                  defaultValue={settings.suppliers?.join("\n") ?? ""}
                />
              </label>
              <p>{it ? "Righe consentite" : "Allowed rows"}</p>
              <ul>
                {selected.rows.map((row) => (
                  <li key={row}>{row}</li>
                ))}
              </ul>
              <label>
                <input type="checkbox" required name="approve" />
                {it ? "Ho verificato tutte le righe." : "I reviewed every row."}
              </label>
            </>
          ) : null}
        </fieldset>
      ) : null}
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

interface DocumentsProps {
  quote: string;
  list: DocumentList;
  it: boolean;
  order?: string;
  lines?: string[];
  accepted?: boolean;
}

/** A document that may no longer be read takes the whole state of the page with it. */
export function Documents(props: DocumentsProps) {
  const [closed, close] = useState(0);
  return (
    <OpenDocuments
      key={closed}
      {...props}
      closed={closed > 0}
      close={() => close((times) => times + 1)}
    />
  );
}

function OpenDocuments({
  quote,
  list,
  it,
  order,
  lines,
  accepted,
  closed,
  close,
}: DocumentsProps & { closed: boolean; close: () => void }) {
  const [state, action] = useActionState(documentAction, {});
  const shown = state.pdf ? state.id : undefined;
  const refused = useEffectEvent(close);
  // The file stays in the page's memory, so the page asks again while it holds one.
  useEffect(() => {
    if (!shown) return;
    let current = true;
    const check = () => {
      if (document.visibilityState !== "visible") return;
      documentStillOpen(quote, shown).then(
        (open) => {
          if (current && !open) refused();
        },
        () => undefined,
      );
    };
    const timer = setInterval(check, 15000);
    const events = ["focus", "online", "pageshow"] as const;
    for (const event of events) window.addEventListener(event, check);
    document.addEventListener("visibilitychange", check);
    return () => {
      current = false;
      clearInterval(timer);
      for (const event of events) window.removeEventListener(event, check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [quote, shown]);
  const hidden = <input type="hidden" name="quote" value={quote} />;
  if (!list.active && !list.originals.length) return null;
  return (
    <section className="room__section" data-plugin-documents="">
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
          {list.active && list.fiscal?.revision === order ? (
            <details>
              <summary>
                {it ? "Verifica fiscale" : "Tax review"} ·{" "}
                {list.fiscal.checked
                  ? it
                    ? "Verificato"
                    : "Checked"
                  : it
                    ? "Da verificare"
                    : "Pending"}
              </summary>
              <form action={action}>
                {hidden}
                <input type="hidden" name="mode" value="verify" />
                <input type="hidden" name="order" value={order} />
                <p>
                  {list.fiscal.pack} · {list.fiscal.version} · {list.fiscal.regime} ·{" "}
                  {list.fiscal.kind} · {list.fiscal.date}
                </p>
                {list.fiscal.labels.map((label, i) => (
                  <Input
                    key={label}
                    name={"identifier" + i}
                    label={label}
                    maxLength={200}
                    autoComplete="off"
                  />
                ))}
                <label>
                  <input type="checkbox" required name="approve" />{" "}
                  {it
                    ? "Ho verificato l’applicabilità di questo regime al cliente e all’operazione."
                    : "I verified that this regime applies to the buyer and transaction."}
                </label>
                <Submit label={it ? "Registra verifica" : "Record review"} />
              </form>
            </details>
          ) : null}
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
          {lines?.map((line, i) =>
            !list.lines.includes(line) ? null : (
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
            ),
          )}
          {/* Never depends on the links this person sees: that would say that others exist. */}
          {accepted ? (
            <form action={action}>
              {hidden}
              <input type="hidden" name="mode" value="revoke" />
              <p className="field__hint">
                {it
                  ? "La revoca chiude tutti i link di produzione di questo preventivo, anche quelli che potresti non vedere."
                  : "Revoking closes every production link of this quote, including links that you may not see."}
              </p>
              <Submit label={it ? "Revoca tutti i link" : "Revoke all links"} />
            </form>
          ) : null}
        </>
      )}
      {state.message ? <p role="status">{state.message}</p> : null}
      {closed && !state.message && !state.pdf ? (
        <p role="status">{it ? "Documento non disponibile." : "Document unavailable."}</p>
      ) : null}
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
      {state.supplier ? (
        <p>
          {it ? "Fornitore" : "Supplier"} · {state.supplier}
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
      {state.url ? (
        <p className="form__notice">
          {it ? "Copia ora il link." : "Copy the link now."} <code>{state.url}</code>
        </p>
      ) : null}
    </section>
  );
}
