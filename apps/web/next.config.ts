// SPDX-License-Identifier: AGPL-3.0-only
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // PDFKit (S38 quote print) reads its own data files at load time, which a
  // bundled copy cannot find; the server loads it from node_modules instead.
  serverExternalPackages: ["pdfkit"],
  // The pages of a password reset (S08) send no Referer anywhere. The token of
  // a reset link is in the fragment, which no browser puts in a Referer; this
  // keeps even the path of these pages to themselves.
  async headers() {
    return ["/reset-password", "/forgot-password"].map((source) => ({
      source,
      headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
    }));
  },
};

export default nextConfig;
