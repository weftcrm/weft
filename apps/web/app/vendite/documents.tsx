// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { DocumentList, documentSettings } from "@weft/core";
import { useActionState, useEffect, useEffectEvent, useRef, useState } from "react";
import { Input } from "../../ui/input";
import { Submit } from "../../ui/submit";
import { type DocumentState, documentAction } from "./document-actions";
import { ShopCheck } from "./shop-check";
import { SupplierSheets } from "./supplier-sheets";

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
          {selected.rows?.length || selected.numbers ? (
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
                {selected.rows?.map((row) => (
                  <li key={row}>{row}</li>
                ))}
                {Object.entries(selected.numbers ?? {}).map(([label, unit]) => (
                  <li key={`${label} ${unit}`}>
                    {label}: {it ? "un numero" : "a number"} {unit}
                  </li>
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
  person: string;
  list: DocumentList;
  it: boolean;
  order?: string;
  lines?: string[];
  accepted?: boolean;
}

type Issue = { list: DocumentList; url: string | undefined };
type Answer = { state: DocumentState; list: DocumentList; issue: Issue | undefined };

/** What the block holds belongs to one person and one quote. Another one starts from zero. */
export function Documents(props: DocumentsProps) {
  return <Block key={`${props.person} ${props.quote}`} {...props} />;
}

function Block({ quote, person, list, it, order, lines, accepted }: DocumentsProps) {
  // While the block shows or waits for a file, a pending confirmation or a link, it asks whether
  // the person may still open all that it listed. A refusal closes it until the page is loaded
  // again. A link is shown only after a yes to a question asked after its issue.
  const [access, setAccess] = useState<{ closed?: true; yes?: Issue | undefined }>({});
  const [{ state, issue, ...from }, send, waiting] = useActionState(
    async (previous: Answer, form: FormData): Promise<Answer> => {
      const state = await documentAction({}, form);
      const done = !state.pdf && (state.url || state.id);
      const kept = form.get("mode") === "revoke" ? undefined : previous.issue;
      return { state, list, issue: done ? { list, url: state.url } : kept };
    },
    { state: {}, list, issue: undefined },
  );
  const link = issue?.url ? issue : undefined;
  const held = [waiting && list, state.pdf && from.list, link?.list].filter((l) => !!l);
  const asking = useRef(false);
  // A plain request, one at a time: a server action would make the person's actions wait. Any
  // answer that is not a yes is a refusal: a no, an ended session, an error or 20 seconds.
  const check = useEffectEvent(async () => {
    if (access.closed || asking.current || !held.length || document.visibilityState !== "visible")
      return;
    asking.current = true;
    const yes = await fetch("/vendite/quotes/document", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        quote,
        person,
        lines: held.flatMap((l) => l.lines),
        originals: held.flatMap((l) => l.originals),
        writes: held.some((l) => l.suppliers),
      }),
    })
      .then(async (response) => response.ok && (await response.json()).open === true)
      .catch(() => false);
    // Closed is final: no question starts after a refusal, and no answer leaves that state.
    asking.current = !yes;
    setAccess((now) => (now.closed ? now : yes ? { yes: link } : { closed: true }));
  });
  useEffect(() => {
    const ask = () => void check();
    const timer = setInterval(ask, 15000);
    const stop = new AbortController();
    for (const event of ["focus", "online", "pageshow", "visibilitychange"])
      window.addEventListener(event, ask, { signal: stop.signal });
    return () => {
      clearInterval(timer);
      stop.abort();
    };
  }, []);
  // At once when an issue ends, or right after the question that was then on its way.
  useEffect(() => {
    if (link && access.yes !== link) check();
  }, [link, access]);
  const heading = (
    <h2 className="room__heading">
      {order
        ? it
          ? "Documento d’ordine"
          : "Order document"
        : it
          ? "File per il fornitore"
          : "Supplier file"}
    </h2>
  );
  if (access.closed)
    return (
      <section className="room__section" data-plugin-documents="">
        {heading}
        {issue ? (
          <p role="status">
            {it
              ? "Il documento potrebbe essere stato emesso. "
              : "The document may have been issued. "}
            {order
              ? it
                ? "Chi ha ancora accesso lo trova nell’elenco."
                : "A person who still has access finds it in the list."
              : it
                ? "Il link non è mostrato qui. Chi ha ancora accesso lo trova nell’elenco e da lì può creare un nuovo link, che chiude quello precedente."
                : "The link is not shown here. A person who still has access finds it in the list and can create a new link there, which closes the previous one."}
          </p>
        ) : null}
        <p role="status">
          {it
            ? "Il documento non è più in questa pagina. Ricarica la pagina."
            : "The document is no longer on this page. Load the page again."}
        </p>
        <button type="button" className="button" onClick={() => window.location.reload()}>
          {it ? "Ricarica la pagina" : "Load the page again"}
        </button>
      </section>
    );
  const hidden = <input type="hidden" name="quote" value={quote} />;
  if (!list.active && !list.originals.length && !list.production) return null;
  const sheets = new Set([
    ...(list.production?.checks.map((check) => check.sheet?.id) ?? []),
    ...(list.production?.supplier?.documents.map(({ id }) => id) ?? []),
  ]);
  return (
    <section className="room__section" data-plugin-documents="">
      {heading}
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
              <form action={send}>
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
          {list.active && list.orderPreview ? (
            <form action={send}>
              {hidden}
              <input type="hidden" name="order" value={order} />
              <input type="hidden" name="mode" value="preview" />
              <Submit label={it ? "Anteprima" : "Preview"} />
            </form>
          ) : null}
          {list.originals
            .filter((id) => !sheets.has(id))
            .map((id) => (
              <form key={id} action={send}>
                {hidden}
                <input type="hidden" name="mode" value="original" />
                <input type="hidden" name="id" value={id} />
                <Submit label={(it ? "Originale " : "Original ") + id} />
              </form>
            ))}
          {list.production ? (
            <>
              <ShopCheck view={list.production} quote={quote} order={order} it={it} send={send} />
              <SupplierSheets
                view={list.production}
                quote={quote}
                order={order}
                it={it}
                send={send}
              />
            </>
          ) : null}
        </>
      ) : (
        <>
          {lines?.map((line, i) =>
            !list.lines.includes(line) ? null : (
              <form key={line} className="quote-actions" action={send}>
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
            <form action={send}>
              {hidden}
              <input type="hidden" name="mode" value="revoke" />
              <p className="field__hint">
                {it
                  ? "La revoca chiude tutti i link di questo preventivo, anche quello del preventivo intero e quelli che potresti non vedere."
                  : "Revoking closes every link of this quote, including the link of the whole quote and links that you may not see."}
              </p>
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
      {state.supplier ? (
        <p>
          {it ? "Fornitore" : "Supplier"} · {state.supplier}
        </p>
      ) : null}
      {state.reference ? <p>{state.reference}</p> : null}
      {state.pendingIssue && (order || accepted) ? (
        <form action={send}>
          {hidden}
          <input type="hidden" name="mode" value="confirm" />
          <input type="hidden" name="id" value={state.id} />
          {!order ? <input type="hidden" name="line" value="supplier" /> : null}
          <Submit primary label={it ? "Conferma emissione" : "Confirm issue"} />
        </form>
      ) : null}
      {link && access.yes === link ? (
        <p className="form__notice">
          {it ? "Copia ora il link." : "Copy the link now."} <code>{link.url}</code>
        </p>
      ) : null}
    </section>
  );
}
