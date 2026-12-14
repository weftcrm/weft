// SPDX-License-Identifier: AGPL-3.0-only

const CALLS = [
  "launchOutcome(",
  "launcherReply(",
  "startEngineeringSupervisor(",
  "runContact(",
  "dispatchFact(",
  "results.",
  "throw",
  "assert.",
  "docker(",
  "privileged(",
  "counter(",
  "run(",
] as const;

const PREFIX_SENSITIVE = new Set<string>(["assert.", "docker(", "privileged(", "counter(", "run("]);

function mask(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    if (rest.startsWith("/*")) {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
      continue;
    }
    if (rest.startsWith("//")) {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? source.length : end;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    const quote = source[i];
    if (quote === '"' || quote === "'" || quote === "`") {
      out += " ";
      i++;
      while (i < source.length) {
        if (source[i] === "\\") {
          out += source[i] === "\n" ? "\n" : " ";
          i++;
          if (i < source.length) {
            out += source[i] === "\n" ? "\n" : " ";
            i++;
          }
          continue;
        }
        if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
          out += "${";
          i += 2;
          let depth = 1;
          while (i < source.length && depth > 0) {
            const char = source[i] ?? "";
            if (char === "{") depth++;
            else if (char === "}") depth--;
            out += char;
            i++;
          }
          continue;
        }
        if (source[i] === quote) {
          out += " ";
          i++;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out += source[i];
    i++;
  }
  return out;
}

function markRange(guarded: boolean[], from: number, to: number) {
  for (let i = from; i < to && i < guarded.length; i++) guarded[i] = true;
}

function matchingBrace(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

function markHelperDefinitions(source: string, guarded: boolean[]) {
  const pattern = /(?:async\s+)?function\s+[A-Za-z0-9_]+\s*\(/g;
  for (const match of source.matchAll(pattern)) {
    const open = source.indexOf("{", (match.index ?? 0) + match[0].length);
    if (open < 0) continue;
    markRange(guarded, open, matchingBrace(source, open));
  }
}

function markDockerWrapper(source: string, guarded: boolean[]) {
  const at = source.indexOf("const docker =");
  if (at < 0) return;
  const arrow = source.indexOf("=>", at);
  if (arrow < 0) return;
  const end = source.indexOf(";", arrow);
  markRange(guarded, arrow, end < 0 ? source.length : end);
}

function markCallbacks(source: string, guarded: boolean[], names: readonly string[]) {
  for (const name of names) {
    let from = 0;
    const needle = `${name}(`;
    while (from < source.length) {
      const at = source.indexOf(needle, from);
      if (at < 0) break;
      from = at + needle.length;
      if (/\bfunction\s+$/.test(source.slice(Math.max(0, at - 16), at))) continue;
      let depth = 1;
      let i = at + needle.length;
      while (i < source.length && depth > 0) {
        const char = source[i];
        if (char === "(") depth++;
        else if (char === ")") depth--;
        else if (char === "=" && source[i + 1] === ">" && depth === 1) {
          i += 2;
          while (i < source.length && /\s/.test(source[i] ?? "")) i++;
          if (source[i] === "{") {
            const end = matchingBrace(source, i);
            markRange(guarded, i, end);
            i = end;
            continue;
          }
          const start = i;
          while (i < source.length && depth > 0) {
            if (source[i] === "(") depth++;
            else if (source[i] === ")") {
              depth--;
              if (depth === 0) break;
            } else if (source[i] === "," && depth === 1) break;
            i++;
          }
          markRange(guarded, start, i);
          continue;
        }
        i++;
      }
    }
  }
}

function bareStatement(call: string, source: string, at: number): boolean {
  const previous = source[at - 1] ?? "";
  const next = source[at + call.length] ?? "";
  if (call === "throw") return !/[\w]/.test(previous) && !/[\w]/.test(next);
  if (call === "results.") return !/[\w]/.test(previous);
  if (PREFIX_SENSITIVE.has(call) && /[.\w]/.test(previous)) return false;
  return true;
}

/** Calls that can throw outside checking() or expect(), which would keep the previous label. */
export function barrierLabelProblems(source: string): string[] {
  const masked = mask(source);
  const guarded = new Array<boolean>(masked.length).fill(false);
  markHelperDefinitions(masked, guarded);
  markDockerWrapper(masked, guarded);
  markCallbacks(masked, guarded, ["checking", "expect"]);
  const labelAt = masked.indexOf("let failedCheck");
  const problems: string[] = [];
  for (const call of CALLS) {
    let from = 0;
    while (from < masked.length) {
      const at = masked.indexOf(call, from);
      if (at < 0) break;
      from = at + call.length;
      if (labelAt >= 0 && at < labelAt) continue;
      if (!bareStatement(call, masked, at)) continue;
      if (call !== "assert." && /function\s+$/.test(masked.slice(Math.max(0, at - 16), at)))
        continue;
      if (!guarded[at]) {
        const line = masked.slice(0, at).split("\n").length;
        problems.push(`${call} line ${line}`);
      }
    }
  }
  for (const assignment of source.matchAll(/failedCheck\s*=\s*([^\n;]+)/g)) {
    const value = assignment[1]?.trim();
    if (value !== "label" && value !== "saved" && value !== '"fixture_setup"') {
      problems.push(`failedCheck = ${value}`);
    }
  }
  return problems;
}
