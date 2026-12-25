// SPDX-License-Identifier: AGPL-3.0-only
// What the person in charge gets when a link is made: its address and its QR code. The code is made
// here, without a call to the outside. Neither is kept, and neither is given a second time.
import type { DocumentLink } from "@weft/core";
import qrcode from "qrcode-generator";

/** One module of the code is one unit. The path holds the dark ones, row by row. */
export function qrPath(text: string): { size: number; path: string } {
  const code = qrcode(0, "M");
  code.addData(text);
  code.make();
  const size = code.getModuleCount();
  let path = "";
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) if (code.isDark(y, x)) path += `M${x} ${y}h1v1h-1z`;
  return { size, path };
}

export function shownLink(link: DocumentLink, base: string) {
  const until = link.expires;
  if (!link.token) return { until };
  const url = new URL(`/document#${link.token}`, base).href;
  return { until, url, code: qrPath(url) };
}
