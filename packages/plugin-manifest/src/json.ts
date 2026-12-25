// SPDX-License-Identifier: MIT

import { INTERACTIVE_DEPTH } from "./interactive.ts";
import { MAX_MANIFEST_BYTES } from "./names.ts";
import { type CheckResult, checkManifest, refused } from "./validate.ts";

export const MAX_MANIFEST_DEPTH = 8;
// The root object schema opens at depth 5. Each nested object adds its properties and itself.
// The deepest rule may hold one list, its enum.
const MAX_INTERACTIVE_JSON_DEPTH = 6 + 2 * INTERACTIVE_DEPTH;
// The scene of a screen has the same grammar and opens at depth 4, one container higher.
const MAX_SCENE_JSON_DEPTH = MAX_INTERACTIVE_JSON_DEPTH - 1;

/** Check a single JSON card, preserving depth and duplicate-key refusals before JSON.parse. */
export function checkManifestJson(text: string): CheckResult {
  const path = "manifest";
  if (typeof text !== "string") return refused({ code: "type", path });
  if (text.length > MAX_MANIFEST_BYTES || Buffer.byteLength(text) > MAX_MANIFEST_BYTES) {
    return refused({ code: "size", path });
  }

  const result = parseBoundedJson(text, true);
  return "value" in result ? checkManifest(result.value) : result;
}

export function parseBoundedJson(
  text: string,
  manifest = false,
): { value: unknown } | Extract<CheckResult, { ok: false }> {
  const path = "manifest";
  // This scan only counts containers and object keys. JSON.parse checks the grammar.
  const stack: ({ keys: Set<string>; key?: string } | null)[] = [];
  try {
    for (let index = 0; index < text.length; index++) {
      const token = text[index];
      if (token === "{" || token === "[") {
        // An action's bounded MCP output schema has two extra containers.
        const limit =
          manifest && stack[0]?.key === "connectors" && stack[2]?.key === "responses"
            ? 11
            : stack[0]?.key === "actions" && stack[1] === null && stack[2]?.key === "mcp"
              ? 10
              : manifest &&
                  stack[0]?.key === "actions" &&
                  stack[1] === null &&
                  stack[2]?.key === "interactive"
                ? MAX_INTERACTIVE_JSON_DEPTH
                : manifest &&
                    stack[0]?.key === "data" &&
                    stack[1]?.key === "consentEvidence" &&
                    stack[2]?.key === "ai" &&
                    stack[3]?.key === "actions" &&
                    stack[5]?.key === "fields" &&
                    stack[7]?.key === "values"
                  ? 9
                  : // The words for a code: personExport.records[].fields[].values.code
                    manifest &&
                      stack[0]?.key === "data" &&
                      stack[1]?.key === "personExport" &&
                      stack[2]?.key === "records" &&
                      stack[4]?.key === "fields" &&
                      stack[6]?.key === "values"
                    ? 9
                    : // A flow condition lists its options inside the block:
                      // ui[].content.flow.blocks[].when.in, or ui[].content.flow.blocks[].when[].in
                      manifest &&
                        stack[0]?.key === "ui" &&
                        stack[2]?.key === "content" &&
                        stack[3]?.key === "flow" &&
                        stack[4]?.key === "blocks" &&
                        stack[6]?.key === "when"
                      ? 10
                      : // The rules of a line kind: check.parts.layouts[].when.field.in
                        manifest &&
                          stack[0]?.key === "data" &&
                          stack[1]?.key === "adds" &&
                          stack[2]?.key === "lineKinds" &&
                          stack[4]?.key === "check"
                        ? 12
                        : // A scene: screens[].scene
                          manifest &&
                            stack[0]?.key === "screens" &&
                            stack[1] === null &&
                            stack[2]?.key === "scene"
                          ? MAX_SCENE_JSON_DEPTH
                          : MAX_MANIFEST_DEPTH;
        if (stack.length >= limit) return refused({ code: "depth", path });
        stack.push(token === "{" ? { keys: new Set() } : null);
      } else if (token === "}" || token === "]") {
        stack.pop();
      } else if (token === '"') {
        const start = index++;
        while (index < text.length && text[index] !== '"') {
          index += text[index] === "\\" ? 2 : 1;
        }
        if (index >= text.length) return refused({ code: "json", path });
        const frame = stack.at(-1);
        if (!frame) continue;
        let next = index + 1;
        while (/[ \t\r\n]/.test(text.charAt(next))) next++;
        if (text[next] !== ":") continue;
        const key: string = JSON.parse(text.slice(start, index + 1));
        if (frame.keys.has(key)) return refused({ code: "duplicate_key", path });
        frame.keys.add(key);
        frame.key = key;
      }
    }
    return { value: JSON.parse(text) };
  } catch {
    return refused({ code: "json", path });
  }
}
