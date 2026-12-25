// SPDX-License-Identifier: AGPL-3.0-only
// A font of the short list as a file, for the pages that cannot use the style sheets of the app.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FontKey } from "@weft/theme";

export const companyFont = (key: FontKey) =>
  readFile(join(process.cwd(), "app", "fonts", `${key}-latin-wght-normal.woff2`));
