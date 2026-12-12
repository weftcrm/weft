// SPDX-License-Identifier: MIT

import { type CheckResult, checkManifest, refused } from "./validate.ts";

export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_MANIFEST_DEPTH = 8;

/** Check a single JSON card, preserving depth and duplicate-key refusals before JSON.parse. */
export function checkManifestJson(text: string): CheckResult {
  const path = "manifest";
  if (typeof text !== "string") return refused({ code: "type", path });
  if (text.length > MAX_MANIFEST_BYTES || Buffer.byteLength(text) > MAX_MANIFEST_BYTES) {
    return refused({ code: "size", path });
  }

  // This scan only counts containers and object keys. JSON.parse checks the grammar.
  const stack: (Set<string> | null)[] = [];
  try {
    for (let index = 0; index < text.length; index++) {
      const token = text[index];
      if (token === "{" || token === "[") {
        if (stack.length === MAX_MANIFEST_DEPTH) return refused({ code: "depth", path });
        stack.push(token === "{" ? new Set() : null);
      } else if (token === "}" || token === "]") {
        stack.pop();
      } else if (token === '"') {
        const start = index++;
        while (index < text.length && text[index] !== '"') {
          index += text[index] === "\\" ? 2 : 1;
        }
        if (index >= text.length) return refused({ code: "json", path });
        const keys = stack.at(-1);
        if (!keys) continue;
        let next = index + 1;
        while (/[ \t\r\n]/.test(text.charAt(next))) next++;
        if (text[next] !== ":") continue;
        const key: string = JSON.parse(text.slice(start, index + 1));
        if (keys.has(key)) return refused({ code: "duplicate_key", path });
        keys.add(key);
      }
    }
    return checkManifest(JSON.parse(text));
  } catch {
    return refused({ code: "json", path });
  }
}
