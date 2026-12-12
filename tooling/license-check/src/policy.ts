// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PolicyRule {
  /** Repository-relative file or directory; "*" matches exactly one segment. */
  path: string;
  license: string;
  /** Repository-relative alternate licence text in the package root of an exact file rule. */
  licenseFile?: string;
  /** false: no executable code may live under this rule (used for CC0 content). */
  code?: boolean;
}

export interface Policy {
  default: string;
  rules: PolicyRule[];
}

export interface PolicyMatch {
  license: string;
  rule: PolicyRule | undefined;
  /** Repository-relative root of the matched rule ("" for the default). */
  root: string;
}

export const POLICY_FILE = "license-policy.json";

export function loadPolicy(root: string): Policy {
  const path = join(root, POLICY_FILE);
  if (!existsSync(path)) throw new Error(`${POLICY_FILE} not found at the repository root`);
  const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Policy>;
  if (typeof raw.default !== "string" || !Array.isArray(raw.rules)) {
    throw new Error(`${POLICY_FILE} needs a "default" licence and a "rules" array`);
  }
  for (const rule of raw.rules) {
    if (typeof rule.path !== "string" || typeof rule.license !== "string" || rule.path === "") {
      throw new Error(`${POLICY_FILE}: every rule needs a non-empty "path" and a "license"`);
    }
    if (rule.licenseFile !== undefined && typeof rule.licenseFile !== "string") {
      throw new Error(`${POLICY_FILE}: "licenseFile" must be a repository-relative file path`);
    }
  }
  return { default: raw.default, rules: raw.rules };
}

function segments(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "" && segment !== ".");
}

/** The licence that applies to a repository-relative path (file or directory). */
export function matchPolicy(policy: Policy, relPath: string): PolicyMatch {
  const pathSegments = segments(relPath);
  let best: PolicyMatch = { license: policy.default, rule: undefined, root: "" };
  let bestLength = 0;
  for (const rule of policy.rules) {
    const ruleSegments = segments(rule.path);
    if (ruleSegments.length > pathSegments.length || ruleSegments.length <= bestLength) continue;
    const matches = ruleSegments.every(
      (segment, index) => segment === "*" || segment === pathSegments[index],
    );
    if (matches) {
      best = {
        license: rule.license,
        rule,
        root: pathSegments.slice(0, ruleSegments.length).join("/"),
      };
      bestLength = ruleSegments.length;
    }
  }
  return best;
}

/**
 * Content folders of official plugins. They are code-free whatever the policy says: removing
 * `code: false` from their rule must not let code in, because NOTICE compares licences only.
 */
export const OFFICIAL_CONTENT_PATH = "plugins/*/content";

function covers(rulePath: string, pathSegments: string[]): boolean {
  const ruleSegments = segments(rulePath);
  return (
    ruleSegments.length <= pathSegments.length &&
    ruleSegments.every((segment, index) => segment === "*" || segment === pathSegments[index])
  );
}

/**
 * True when the path is inside official plugin content, or any rule with `code: false` covers
 * the path or one of its parents.
 */
export function isCodeFree(policy: Policy, relPath: string): boolean {
  const pathSegments = segments(relPath);
  if (covers(OFFICIAL_CONTENT_PATH, pathSegments)) return true;
  return policy.rules.some((rule) => rule.code === false && covers(rule.path, pathSegments));
}

/**
 * The licence map documented in NOTICE: the default licence ("(SPDX: <id>)") and one line per
 * path ("  <path>  <licence>  (...)") in the table after "These paths use a different licence".
 */
export function readNoticeMap(text: string): {
  default: string | undefined;
  rules: Map<string, string>;
} {
  const rules = new Map<string, string>();
  const defaultMatch = /\(SPDX:\s*([^)\s]+)\)/.exec(text);
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith("These paths use a different licence"));
  if (start !== -1) {
    for (const line of lines.slice(start + 1)) {
      if (line.trim() === "") {
        if (rules.size > 0) break;
        continue;
      }
      const match = /^\s+(\S+?)\/?\s+(.+?)(?:\s{2,}\(.*\))?\s*$/.exec(line);
      if (match?.[1] && match[2]) rules.set(match[1], match[2]);
    }
  }
  return { default: defaultMatch?.[1], rules };
}
