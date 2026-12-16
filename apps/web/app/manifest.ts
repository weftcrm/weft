// SPDX-License-Identifier: AGPL-3.0-only
import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Weft",
    short_name: "Weft",
    start_url: "/",
    display: "standalone",
    theme_color: "#4F5BD5",
    background_color: "#ffffff",
    icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }],
  };
}
