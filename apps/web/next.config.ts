// SPDX-License-Identifier: AGPL-3.0-only
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // PDFKit and fontkit (S38 quote print) read their own data files at load
  // time, which a bundled copy cannot find; the server loads them from
  // node_modules instead.
  serverExternalPackages: ["pdfkit", "fontkit"],
  // The pages of a password reset (S08) send no Referer anywhere. The token of
  // a reset link is in the fragment, which no browser puts in a Referer; this
  // keeps even the path of these pages to themselves.
  async headers() {
    return ["/reset-password", "/forgot-password"]
      .map((source) => ({
        source,
        headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
      }))
      .concat([
        {
          source: "/oauth/:path*",
          headers: [
            { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
            { key: "X-Frame-Options", value: "DENY" },
            { key: "Referrer-Policy", value: "no-referrer" },
            { key: "Cache-Control", value: "no-store" },
          ],
        },
        {
          source: "/settings",
          headers: [
            { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
            { key: "X-Frame-Options", value: "DENY" },
          ],
        },
        {
          source: "/confirm/:path*",
          headers: [
            { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
            { key: "X-Frame-Options", value: "DENY" },
            { key: "Referrer-Policy", value: "no-referrer" },
          ],
        },
      ]);
  },
};

export default nextConfig;
