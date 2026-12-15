// SPDX-License-Identifier: AGPL-3.0-only
// The part of fontkit (MIT) the quote print uses: whether a font draws a
// character, and the width of a run of text to read a print back. fontkit
// ships no types of its own.
declare module "fontkit" {
  export interface Font {
    readonly unitsPerEm: number;
    readonly ascent: number;
    readonly descent: number;
    hasGlyphForCodePoint(codePoint: number): boolean;
    layout(text: string): { readonly advanceWidth: number };
  }
  export function create(buffer: Buffer): Font;
}
