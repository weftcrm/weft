// SPDX-License-Identifier: MIT

const messages = {
  required: { en: "Required property.", it: "Proprietà obbligatoria." },
  unknown_property: { en: "Unknown property.", it: "Proprietà sconosciuta." },
  plain_value: { en: "Expected plain JSON data.", it: "Sono richiesti dati JSON semplici." },
  type: { en: "Wrong JSON type.", it: "Tipo JSON errato." },
  length: { en: "Length outside the allowed limits.", it: "Lunghezza fuori dai limiti ammessi." },
  value: {
    en: "Value outside the allowed set or range.",
    it: "Valore fuori dall'insieme o intervallo ammesso.",
  },
  pattern: {
    en: "Invalid format. Use explicit names and values without wildcards.",
    it: "Formato non valido. Usa nomi e valori espliciti, senza caratteri jolly.",
  },
  capability: {
    en: "Use a capability name from the registry.",
    it: "Usa un nome di funzionalità dal registro.",
  },
  duplicate: { en: "Duplicate entry.", it: "Voce duplicata." },
  duplicate_grant: {
    en: "Declare one grant per resource and operation.",
    it: "Dichiara un permesso per risorsa e operazione.",
  },
  duplicate_key: { en: "Duplicate JSON property.", it: "Proprietà JSON duplicata." },
  file: {
    en: "Cannot read a regular manifest file without symlinks.",
    it: "Impossibile leggere un file manifesto regolare senza collegamenti simbolici.",
  },
  size: { en: "The manifest exceeds 64 KiB.", it: "Il manifesto supera 64 KiB." },
  depth: {
    en: "The manifest is nested too deeply.",
    it: "Il manifesto contiene troppi livelli di annidamento.",
  },
  json: {
    en: "The manifest is not JSON encoded as UTF-8.",
    it: "Il manifesto non è JSON in UTF-8.",
  },
} as const;

export type ManifestErrorCode = keyof typeof messages;
export interface ManifestIssue {
  readonly code: ManifestErrorCode;
  readonly path: string;
}

export function formatManifestIssue(issue: ManifestIssue, lang: "en" | "it"): string {
  return `[${issue.code}] ${issue.path}: ${messages[issue.code][lang]}`;
}
