// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { cleanFileName, FILE_LIMITS, mediaTypeOf } from "../file-limits.ts";

export interface KnowledgeExtractor {
  available(): boolean;
  extract(file: File): Promise<string>;
}
const limit = "/usr/bin/prlimit",
  reader = "/usr/bin/pdftotext";

// Stay below the web server action envelope, including multipart overhead.
export const knowledgePdf: KnowledgeExtractor = {
  available() {
    try {
      for (const path of [limit, reader]) accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  async extract(file) {
    const failure = new Error("Cannot read document");
    if (
      !file.size ||
      file.size > Math.min(FILE_LIMITS.maxBytes, 768 * 1024) ||
      file.type !== "application/pdf" ||
      !cleanFileName(file.name).toLowerCase().endsWith(".pdf")
    )
      throw failure;
    const bytes = Buffer.from(await file.arrayBuffer());
    if (mediaTypeOf(bytes) !== "application/pdf" || !this.available()) throw failure;
    return new Promise((resolve, reject) => {
      const child = execFile(
        limit,
        [
          "--as=268435456",
          "--cpu=4",
          "--core=0",
          "--fsize=0",
          "--",
          reader,
          "-enc",
          "UTF-8",
          "-nopgbrk",
          "-",
          "-",
        ],
        {
          cwd: "/",
          env: { NODE_ENV: "production", LANG: "C.UTF-8" },
          timeout: 5000,
          killSignal: "SIGKILL",
          maxBuffer: 65536,
          encoding: "utf8",
        },
        (error, stdout) => {
          const text = stdout.trim();
          if (error || !text || text.includes("\0") || Buffer.byteLength(text) > 65536)
            reject(failure);
          else resolve(text);
        },
      );
      child.stdin?.on("error", () => reject(failure));
      child.stdin?.end(bytes);
    });
  },
};
