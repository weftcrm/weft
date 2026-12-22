// SPDX-License-Identifier: AGPL-3.0-only
import { deflateSync } from "node:zlib";

// One page with a real cross-reference table. Keep the fixture independent
// of installed fonts and external PDF generation tools.
export function samplePdf(
  mode: "text" | "image" | "large" | "overflow" | "compressed" | "recursive" = "text",
) {
  const text =
    mode === "overflow"
      ? ("a".repeat(100) + ") Tj 0 -14 Td (").repeat(720)
      : "Vasi sul ripiano rosso.";
  const content =
    mode === "image"
      ? "q 1 0 0 1 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /G ID x EI Q"
      : `BT /F1 ${mode === "overflow" ? "10" : "12"} Tf 12 12000 Td (${text}) Tj ET`;
  const stream =
    mode === "compressed"
      ? deflateSync(" ".repeat(64 * 1024 * 1024) + content).toString("latin1")
      : content;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${mode === "recursive" ? 2 : 3} 0 R] /Count 1 >>`,
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 1200 13000] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} ${mode === "compressed" ? "/Filter /FlateDecode" : ""} >>\nstream\n${stream}\nendstream`,
  ];
  let data = "%PDF-1.4\n";
  if (mode === "large") data += "% padding\n".repeat(80000);
  const offsets = objects.map((object, i) => {
    const start = data.length;
    data += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(start).padStart(10, "0");
  });
  const start = data.length;
  data += "xref\n0 6\n0000000000 65535 f \n";
  for (const offset of offsets) data += `${offset} 00000 n \n`;
  return Buffer.from(
    data + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`,
    "latin1",
  );
}
