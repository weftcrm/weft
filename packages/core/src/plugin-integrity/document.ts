// SPDX-License-Identifier: AGPL-3.0-only
import {
  checkDocumentDrawings,
  checkDocumentStyle,
  type DocumentDrawings,
  isWoff2,
  MAX_FONT_BYTES,
  type ManifestPersonalDocument,
  type PluginTheme,
  screenFile,
} from "@weft/plugin-manifest";

/** What every document of one kind has in common, as it is frozen beside the first of them. */
export interface DocumentTemplate {
  /** The checked style sheet, written again by Weft. */
  readonly style: string;
  readonly drawings?: DocumentDrawings;
  readonly fonts: readonly {
    readonly family: string;
    readonly weight: number;
    readonly style: "normal" | "italic";
    /** WOFF2 in base64. */
    readonly data: string;
  }[];
  /** The look of the company when the document was made. Missing in the documents from before. */
  readonly theme?: PluginTheme;
  /** The font of the company, WOFF2 in base64, only when the style uses it. */
  readonly themeFont?: string;
}

/** The files that a card names for one document, by their path in the signed inventory. */
export const documentFiles = (card: ManifestPersonalDocument): readonly string[] =>
  [card.style, card.drawings, ...(card.fonts ?? []).map(({ file }) => file)].flatMap((path) =>
    path === undefined ? [] : [screenFile(path)],
  );

function utf8(bytes: Buffer | undefined): string | undefined {
  try {
    return bytes && new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Builds the template from the signed files, or gives nothing when one of them is missing or
 * breaks a rule. It runs at installation, and again on the stored files each time one is used.
 */
export function documentTemplate(
  card: ManifestPersonalDocument,
  file: (path: string) => Buffer | undefined,
): DocumentTemplate | undefined {
  const source = utf8(file(screenFile(card.style)));
  const style = source === undefined ? undefined : checkDocumentStyle(source);
  if (!style?.ok) return undefined;
  let drawings: DocumentDrawings | undefined;
  if (card.drawings !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(utf8(file(screenFile(card.drawings))) ?? "");
    } catch {
      return undefined;
    }
    const checked = checkDocumentDrawings(parsed);
    if (!checked.ok) return undefined;
    drawings = checked.value;
  }
  const fonts: DocumentTemplate["fonts"][number][] = [];
  let total = 0;
  for (const font of card.fonts ?? []) {
    const bytes = file(screenFile(font.file));
    total += bytes?.length ?? 0;
    if (!bytes || !isWoff2(bytes) || total > MAX_FONT_BYTES) return undefined;
    const { family, weight, style: slope } = font;
    fonts.push({ family, weight, style: slope, data: bytes.toString("base64") });
  }
  return { style: style.text, ...(drawings && { drawings }), fonts };
}
