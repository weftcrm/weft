// SPDX-License-Identifier: MIT

import { MAX_MANIFEST_BYTES } from "./names.ts";

const LIMIT = `${MAX_MANIFEST_BYTES / 1024} KiB`;

const messages = {
  consent_erasure_unavailable: {
    en: "Automatic erasure on refusal needs a complete purpose erasure declaration.",
    it: "La cancellazione automatica al rifiuto richiede una dichiarazione completa di cancellazione per finalità.",
  },
  consent_name: {
    en: "Use {givenName} once in a parent or guardian question only.",
    it: "Usa {givenName} una sola volta nella domanda per genitore, unico genitore o tutore.",
  },
  connector_asset_type: {
    en: "Choose glb, obj, ply, stl, pdf, png or jpeg and declare only its matching media type.",
    it: "Scegli glb, obj, ply, stl, pdf, png o jpeg e dichiara solo il tipo di contenuto corrispondente.",
  },
  unknown_slot: {
    en: "The view names an unknown core slot.",
    it: "La vista indica uno spazio di Weft sconosciuto.",
  },
  unknown_component: {
    en: "The view names an unknown component.",
    it: "La vista indica un componente sconosciuto.",
  },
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
  risk: {
    en: "Declare a risk at least as high as every effect.",
    it: "Dichiara un rischio almeno pari a quello di ogni effetto.",
  },
  schedule: {
    en: "Use a possible date and restrict either day of month or day of week.",
    it: "Usa una data possibile e limita il giorno del mese oppure il giorno della settimana.",
  },
  flow_engine: {
    en: 'This flow uses conditions, people, sheet reads, catalogue picks or proposals, added in Weft plugin engine 0.1.1. Set engines.weft to a range that starts at 0.1.1 or later, for example ">=0.1.1 <1.0.0".',
    it: 'Questo flusso usa condizioni, persone, letture di fogli, scelte da catalogo o proposte, aggiunte nel motore plugin di Weft 0.1.1. Imposta engines.weft su un intervallo che parte da 0.1.1 o oltre, per esempio ">=0.1.1 <1.0.0".',
  },
  version_range: {
    en: "Use increasing bounds that contain a release version.",
    it: "Usa limiti crescenti che contengano una versione di rilascio.",
  },
  reference: {
    en: "Declare the referenced line kind, record type or read grant.",
    it: "Dichiara il tipo di riga o record, oppure il permesso di lettura indicato.",
  },
  file: { en: "Cannot read the manifest file.", it: "Impossibile leggere il file manifesto." },
  file_type: { en: "Use a regular manifest file.", it: "Usa un file manifesto regolare." },
  file_path: {
    en: "Use a manifest path without parent traversal.",
    it: "Usa un percorso senza risalire alle cartelle superiori.",
  },
  file_symlink: {
    en: "Use the real path to the manifest. Symbolic links are refused, including in parent directories.",
    it: "Usa il percorso reale del manifesto. I collegamenti simbolici sono rifiutati anche nelle cartelle superiori.",
  },
  file_missing: {
    en: "The manifest or a parent directory does not exist.",
    it: "Il manifesto o una cartella superiore non esiste.",
  },
  file_access: {
    en: "Permission to read the manifest was denied.",
    it: "Permesso di lettura del manifesto negato.",
  },
  file_platform: {
    en: "Manifest file checks require macOS or Linux.",
    it: "Il controllo dei file manifesto richiede macOS o Linux.",
  },
  size: { en: `The manifest exceeds ${LIMIT}.`, it: `Il manifesto supera ${LIMIT}.` },
  depth: {
    en: "The manifest is nested too deeply.",
    it: "Il manifesto contiene troppi livelli di annidamento.",
  },
  export_file: {
    en: "The description of the export is not JSON in UTF-8, exceeds 256 KiB, repeats a key, or takes more than 1 MiB with its shared words in place.",
    it: "La descrizione della copia dei dati non è JSON in UTF-8, supera 256 KiB, ripete una chiave o supera 1 MiB con le parole condivise al loro posto.",
  },
  export_word: {
    en: "Use a key of the shared words.",
    it: "Usa una chiave delle parole condivise.",
  },
  json: {
    en: "The manifest is not JSON encoded as UTF-8.",
    it: "Il manifesto non è JSON in UTF-8.",
  },
} as const;

export type ManifestErrorCode = keyof typeof messages;

export function isManifestErrorCode(value: unknown): value is ManifestErrorCode {
  return typeof value === "string" && Object.hasOwn(messages, value);
}

export interface ManifestIssue {
  readonly code: ManifestErrorCode;
  readonly path: string;
}

export function formatManifestIssue(issue: ManifestIssue, lang: "en" | "it"): string {
  return `[${issue.code}] ${issue.path}: ${messages[issue.code][lang]}`;
}
