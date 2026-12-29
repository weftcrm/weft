// SPDX-License-Identifier: AGPL-3.0-only
// The checks of the return rehearsal by name, and what their results say. act.ts makes them. The
// names are also how return-exceptions.json says what covers a change, so keep the ones in use.
// No dependency: the tests, the driver and the two programs all read this file.

/** What one visit writes. */
export const WRITES = [
  "new contact",
  "new company contact",
  "new contact with a phone number",
  "new attached file",
  "new record",
  "new signed quote",
  "new order",
  "new payment",
  "new open quote",
  "new conversation",
  "new plugin record",
  "new custom value",
  "new note over MCP",
  "new erasure",
  "new job",
] as const;

/** What a visit reads of itself and of each earlier one. */
export const READS = [
  "contact",
  "contact page",
  "company contact",
  "possible duplicates",
  "contact search",
  "attached file",
  "record",
  "signed quote",
  "signed quote page",
  "print of the signed quote",
  "signed sheet",
  "open quote",
  "open quote page",
  "prints of the open quote",
  "order revisions",
  "order pages",
  "payments",
  "conversation",
  "conversation page",
  "plugin record",
  "contact over MCP",
  "search index",
  "job of the worker",
  "history of the contact",
  "erased contact",
] as const;

/** What a visit changes in the data of each earlier one. */
export const CHANGES = [
  "changed company contact",
  "changed record",
  "changed order",
  "further payment",
  "changed open quote",
  "further reply",
  "changed plugin record",
] as const;

/** What a visit reads once, over all the data. */
export const WHOLE = [
  "amounts to collect",
  "print settings",
  "rights journal",
  "action log",
] as const;

export type Check =
  | (typeof WRITES)[number]
  | (typeof READS)[number]
  | (typeof CHANGES)[number]
  | (typeof WHOLE)[number];
export const CHECKS: readonly string[] = [...WRITES, ...READS, ...CHANGES, ...WHOLE];

/** The outcome of one check in one visit. */
export interface Result {
  check: string;
  /** The visit that wrote the data. */
  visit?: string;
  seconds: number;
  problem?: string;
}

const named = ({ check, visit }: Pick<Result, "check" | "visit">) =>
  visit === undefined ? check : `${check}, ${visit}`;

/** Every check a visit has to report: `earlier` wrote before, `label` writes now. */
export function expected(earlier: readonly string[], label?: string): string[] {
  const of = (checks: readonly string[], visit: string) =>
    checks.map((check) => named({ check, visit }));
  return [
    ...earlier.flatMap((visit) => of(READS, visit)),
    ...(earlier.length ? WHOLE : []),
    ...(label === undefined
      ? []
      : [
          ...earlier.flatMap((visit) => of(CHANGES, visit)),
          ...of(WRITES, label),
          // What was changed and written is read again, worker included.
          ...[...earlier, label].flatMap((visit) => of(READS, visit)),
          ...WHOLE,
        ]),
  ];
}

export interface Settled {
  passed: number;
  failed: Result[];
  /** Expected and not reported. A visit that says nothing has proved nothing. */
  missing: string[];
  /** Reported and not expected: the list above and act.ts do not agree. */
  unexpected: string[];
}

export function settle(results: readonly Result[], wanted: readonly string[]): Settled {
  const left = [...wanted];
  const unexpected: string[] = [];
  for (const result of results) {
    const at = left.indexOf(named(result));
    if (at < 0) unexpected.push(named(result));
    else left.splice(at, 1);
  }
  const failed = results.filter(({ problem }) => problem !== undefined);
  return { passed: results.length - failed.length, failed, missing: left, unexpected };
}

export function problemsOf({ failed, missing, unexpected }: Settled): string[] {
  return [
    ...failed.map((result) => `  ${named(result)}: ${result.problem}`),
    ...(missing.length ? [`  did not run: ${missing.join("; ")}`] : []),
    ...(unexpected.length ? [`  not expected: ${unexpected.join("; ")}`] : []),
  ];
}

export interface Trace {
  /** The database refused or failed at an object that a newer migration touched. */
  causes: string[];
  /** Only a place to look: nothing links it to the failure. */
  clues: string[];
}

/**
 * Looks for the failure in the PostgreSQL log, whose lines start with [database]. An error counts
 * as a cause only when it was raised at the object itself: its context names the changed function,
 * or its message names the added constraint, column or index.
 */
export function trace(
  log: string,
  database: string,
  changed: Readonly<Record<string, string>>,
): Trace {
  const errors: string[] = [];
  let mine = false;
  for (const line of log.split("\n")) {
    const start = /^\[([^\]]*)\] (\w+):/.exec(line);
    if (start) mine = start[1] === database && ["ERROR", "CONTEXT"].includes(start[2] ?? "");
    if (mine) errors.push(line);
  }
  const text = errors.join("\n");
  const functions = new Set(text.match(/\bweft\w*\.\w+(?=\()/g));
  const quoted = new Set([...text.matchAll(/"([^"]+)"/g)].map(([, name]) => name));
  const hit = (object: string) => {
    const [kind = "", ...rest] = object.split(" ");
    const name = rest.join(" ");
    if (kind === "function") {
      const [path = ""] = name.split("(");
      return functions.has(path) || quoted.has(path.slice(path.indexOf(".") + 1));
    }
    return ["constraint", "index", "column", "trigger"].includes(kind)
      ? quoted.has(name.slice(name.lastIndexOf(".") + 1).replace(/^"|"$/g, ""))
      : false;
  };
  const causes: string[] = [];
  const clues: string[] = [];
  for (const [object, migration] of Object.entries(changed))
    if (hit(object))
      causes.push(
        `${migration} breaks the return: the database stopped the previous program at ${object}.`,
      );
    else if (/^(function|constraint|index|trigger|rule|rows|sequence|type) /.test(object))
      clues.push(`${migration} ${object}`);
  return { causes, clues };
}
