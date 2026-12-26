// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { ConsentOption, ContactRelations } from "@weft/core";
import qrcode from "qrcode-generator";
import { useEffect, useRef, useState } from "react";
import type { Locale } from "../../../i18n/locale";
import { translator } from "../../../i18n/translate";

const status = {
  declared: "Dichiarato dal titolare, prova non disponibile",
  yes: "Consenso valido",
  no: "Consenso rifiutato",
  revoked: "Consenso revocato",
  renew: "Serve una nuova scelta personale",
  none: "Nessuna scelta",
};
export function ConsentControls({
  subject,
  option,
  family,
  locale,
}: {
  subject: string;
  option: ConsentOption;
  family: ContactRelations["relations"];
  locale: Locale;
}) {
  const t = translator(locale);
  const ref = useRef<HTMLDetailsElement>(null);
  const anchor = "consent-" + option.pluginId + "/" + option.purpose;
  useEffect(() => {
    const reveal = () => {
      if (!ref.current || location.hash !== "#" + anchor) return;
      ref.current.open = true;
      ref.current.querySelector("summary")?.focus();
      ref.current.scrollIntoView({ block: "center" });
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    return () => window.removeEventListener("hashchange", reveal);
  }, [anchor]);
  const [role, setRole] = useState("");
  const [link, setLink] = useState("");
  const [qr, setQr] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const review = ["yes", "no", "revoked"].includes(option.status);
  return (
    <details ref={ref} id={anchor}>
      <summary>{option.question}</summary>
      <p>{status[option.status]}</p>
      {option.originals?.map((file) => (
        <form key={file.id} action="/files/c/download" method="post">
          <input type="hidden" name="contact" value="history" />
          <input type="hidden" name="subject" value={subject} />
          <input type="hidden" name="file" value={file.id} />
          <button type="submit">Scarica originale · {file.name}</button>
          {file.authorNotRecorded ? <p>{t("record.author.notRecorded")}</p> : null}
        </form>
      ))}
      {option.receipt ? (
        <a href={`/consent/file?id=${option.receipt.id}`} download>
          Scarica la prova
        </a>
      ) : null}
      {option.writable ? (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const channel = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
            if (!channel || busy) return;
            setBusy(true);
            setNotice("");
            setLink("");
            setQr("");
            try {
              const response = await fetch("/consent/issue", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  ...Object.fromEntries(new FormData(form)),
                  role: channel === "cancel" ? "self" : role,
                  subject,
                  plugin: option.plugin,
                  purpose: option.purpose,
                  channel,
                  review,
                }),
              });
              if (!response.ok) throw Error();
              const result = await response.json();
              if (result.cancelled) {
                setNotice("Collegamento revocato.");
                return;
              }
              if (channel === "tablet") {
                // A hard navigation drops the client router and its in-memory contact cache.
                window.location.replace(result.url);
                return;
              }
              if (channel === "qr") {
                const code = qrcode(0, "M");
                code.addData(result.url);
                code.make();
                setQr(code.createDataURL(6));
              }
              setLink(result.url);
            } catch {
              setNotice("Richiesta non disponibile. Verifica i dati e aggiorna la pagina.");
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset disabled={busy}>
            <legend>{review ? "Rivedi o cambia la scelta" : "Richiedi il consenso"}</legend>
            <label>
              Chi risponde
              <select
                name="role"
                required
                value={role}
                onChange={(event) => setRole(event.target.value)}
              >
                <option value="">Scegli</option>
                <option value="self">La persona maggiorenne</option>
                <option value="parent">Genitore</option>
                <option value="soleParent">Unico genitore che decide</option>
                {option.guardian ? <option value="guardian">Tutore</option> : null}
              </select>
            </label>
            {role === "parent" || role === "soleParent" || role === "guardian" ? (
              <>
                <label>
                  Familiare verificato
                  <select name="responder" required>
                    <option value="">Scegli</option>
                    {family
                      .filter((r) => r.type === "family" && r.name)
                      .map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  Data di nascita del minore
                  <input required type="date" name="birth" />
                </label>
              </>
            ) : null}
            <button type="submit" value="tablet">
              Mostra sul tablet e disconnettimi
            </button>
            <button type="submit" value="qr">
              Mostra QR
            </button>
            <button type="submit" value="link">
              Crea collegamento
            </button>
            <button type="submit" formNoValidate value="cancel">
              Revoca collegamento
            </button>
          </fieldset>
          {link ? (
            <>
              <p>Valido una volta per 24 ore.</p>
              {qr ? (
                <img
                  src={qr}
                  alt="QR per aprire la richiesta di consenso"
                  style={{ maxWidth: "100%" }}
                />
              ) : null}
              <label>
                Collegamento personale
                <input readOnly value={link} onFocus={(event) => event.target.select()} />
              </label>
            </>
          ) : null}
          <p role="status">{notice}</p>
        </form>
      ) : null}
    </details>
  );
}
