// SPDX-License-Identifier: AGPL-3.0-only
// What the newer migrations change for the previous program, and who has to know.
//
// A signed return approval can cover additions and new function bodies. Everything else stops the
// previous program at startup (packages/core/src/return-check.ts), so it is a break: it needs a
// bridge release or a restore, and packages/core/return-exceptions.json has to say so.
import type { ReturnApproval } from "../../src/return-approval.ts";
import type { Entry } from "../../src/return-catalog.ts";

/** The catalog of one database after one migration. */
export interface Snapshot {
  /** The migration that ran last. */
  migration: string;
  catalog: readonly Entry[];
  /** "role grant" as in packages/core/src/grants.ts, or "PUBLIC grant". */
  grants: readonly string[];
}

export interface Break {
  /** The last migration that changed the object. */
  migration: string;
  /** For example "function weft.quote_page(uuid)". */
  object: string;
  problem: string;
}

export interface Plan extends Pick<ReturnApproval, "added" | "functions" | "replaced" | "grants"> {
  breaks: Break[];
  /** The last migration that changed each object, to name one that fails only in use. */
  changed: Record<string, string>;
}

/** One step without a direct return, declared in the pull request that adds it. */
export interface Exception {
  migration: string;
  /** How an operator goes back: through a bridge release, or from the archive of the update. */
  way: "bridge" | "restore";
  /** Every break of the migration, as the check names it. */
  breaks: string[];
  reason: string;
}

// The order of json_build_array in return-catalog.ts.
const ATTRIBUTES = [
  "owner",
  "language",
  "kind",
  "security definer",
  "leakproof",
  "strict",
  "returns a set",
  "volatility",
  "parallel safety",
  "cost",
  "rows",
  "settings",
  "support function",
  "result",
  "arguments",
  "execution by the owner",
];
const ADDITIONS = new Set(["column", "constraint", "index", "relation", "trigger", "rule"]);

const key = ({ kind, name }: Pick<Entry, "kind" | "name">) => `${kind} ${name}`;
const text = (entries: readonly Entry[] = []) =>
  JSON.stringify(entries.map((e) => [e.checksum, e.attributes]).sort());

function group(catalog: readonly Entry[]) {
  const groups = new Map<string, Entry[]>();
  for (const entry of catalog) {
    const list = groups.get(key(entry));
    if (list) list.push(entry);
    else groups.set(key(entry), [entry]);
  }
  return groups;
}

/** The catalog key of what "role table weft.sites: SELECT" gives access to. */
function grantedObject(entry: string): string {
  const object = entry.slice(entry.indexOf(" ") + 1, entry.lastIndexOf(": "));
  return /^(function|column) /.test(object) ? object : object.replace(/^.* /, "relation ");
}

function changedAttributes(before: Entry, after: Entry): string {
  const [old, now] = [before, after].map((e): unknown[] => JSON.parse(e.attributes ?? "[]"));
  const names = ATTRIBUTES.filter(
    (_, index) => JSON.stringify(old?.[index]) !== JSON.stringify(now?.[index]),
  );
  return `changes ${names.join(", ") || "its attributes"}`;
}

const without = (some: Set<string>, others: Set<string>) =>
  [...some].filter((entry) => !others.has(entry));

/** Compares the catalog of the previous program with the one after each newer migration. */
export function planReturn(snapshots: readonly Snapshot[]): Plan {
  const first = snapshots[0];
  const last = snapshots.at(-1);
  if (!first || !last) throw new Error("No catalog to compare");
  const changed: Record<string, string> = {};
  snapshots.slice(1).forEach((snapshot, index) => {
    const before = snapshots[index] as Snapshot;
    const [old, now] = [group(before.catalog), group(snapshot.catalog)];
    for (const name of new Set([...old.keys(), ...now.keys()]))
      if (text(old.get(name)) !== text(now.get(name))) changed[name] = snapshot.migration;
    const [had, has] = [new Set(before.grants), new Set(snapshot.grants)];
    for (const grant of [...without(had, has), ...without(has, had)])
      changed[`grant ${grant}`] = snapshot.migration;
  });

  const plan: Plan = { added: [], functions: [], replaced: [], grants: [], breaks: [], changed };
  const refuse = (object: string, problem: string) =>
    plan.breaks.push({ migration: changed[object] ?? last.migration, object, problem });
  const [old, now] = [group(first.catalog), group(last.catalog)];
  const names = new Set(
    first.catalog.filter((e) => e.kind === "function").map((e) => e.name.split("(")[0]),
  );
  for (const object of new Set([...old.keys(), ...now.keys()])) {
    const [before = [], after = []] = [old.get(object), now.get(object)];
    if (text(before) === text(after)) continue;
    const [was, is] = [before[0], after[0]];
    if (!is) refuse(object, "is removed");
    else if (!was) {
      const { kind, name, checksum } = is;
      if (after.length > 1) refuse(object, "is added more than once under one name");
      else if (kind === "function" && names.has(name.split("(")[0]))
        refuse(object, "adds another form of a function the previous program has");
      else if (kind === "function" && /^weft\.[a-z][a-z0-9_]*\(.*\)$/.test(name))
        plan.functions.push({ signature: name, checksum });
      else if (ADDITIONS.has(kind) && name.startsWith("weft."))
        plan.added.push({ kind, name, checksum });
      else if (kind === "internal") refuse(object, "is a foreign key, with triggers on both sides");
      else refuse(object, "is added, and an approval cannot cover it");
    } else if (is.kind !== "function" || before.length > 1 || after.length > 1)
      refuse(object, "changes");
    else if (was.attributes !== is.attributes) refuse(object, changedAttributes(was, is));
    else if (!is.name.startsWith("weft.")) refuse(object, "changes outside the weft schema");
    else plan.replaced.push({ signature: is.name, from: was.checksum, to: is.checksum });
  }

  const fresh = new Set(plan.functions.map((f) => `function ${f.signature}: EXECUTE`));
  const [had, has] = [new Set(first.grants), new Set(last.grants)];
  for (const entry of without(has, had)) {
    const [role = "", ...rest] = entry.split(" ");
    const grant = rest.join(" ");
    if (role !== "PUBLIC" && fresh.has(grant)) plan.grants.push({ role, grant });
    else refuse(`grant ${entry}`, "is added to something the previous program has");
  }
  // The grants of a removed object go with it, and that object is already a break.
  for (const entry of without(had, has))
    if (now.has(grantedObject(entry)))
      refuse(`grant ${entry}`, "is taken away from the previous program");
  return plan;
}

export function readExceptions(json: string, migrations: readonly string[]): Exception[] {
  const list: Exception[] = JSON.parse(json);
  const seen = new Set<string>();
  for (const entry of list) {
    const keys = Object.keys(entry).sort().join();
    if (
      keys !== "breaks,migration,reason,way" ||
      !["bridge", "restore"].includes(entry.way) ||
      !Array.isArray(entry.breaks) ||
      !entry.breaks.length ||
      entry.breaks.some((item) => typeof item !== "string" || !item) ||
      typeof entry.reason !== "string" ||
      entry.reason.trim().length < 20
    )
      throw new Error(
        `Invalid return exception for ${entry.migration}: it needs migration, way (bridge or restore), breaks and a reason`,
      );
    if (!migrations.includes(entry.migration))
      throw new Error(`Return exception for ${entry.migration}, which is not a migration`);
    if (seen.has(entry.migration)) throw new Error(`Two return exceptions for ${entry.migration}`);
    seen.add(entry.migration);
  }
  return list;
}

export interface Verdict {
  /** "return": go back directly. "declared": a known step without one. */
  result: "return" | "declared" | "blocked";
  lines: string[];
}

/** Every break has to be declared, and every declared break has to be there. */
export function judge(
  breaks: readonly Break[],
  exceptions: readonly Exception[],
  newer: readonly string[],
): Verdict {
  const declared = exceptions.filter((e) => newer.includes(e.migration));
  const known = (b: Break) =>
    declared.some((e) => e.migration === b.migration && e.breaks.includes(b.object));
  const missing = breaks.filter((b) => !known(b));
  const stale = declared.flatMap((e) =>
    e.breaks
      .filter((object) => !breaks.some((b) => b.migration === e.migration && b.object === object))
      .map(
        (object) => `${e.migration} declares ${object}, but the check does not find that break.`,
      ),
  );
  if (missing.length || stale.length)
    return {
      result: "blocked",
      lines: [
        ...missing.map((b) => `${b.migration} breaks the return: ${b.object} ${b.problem}.`),
        ...(missing.length
          ? [
              "Keep what the previous program uses, or ship a bridge release first. If neither is possible, declare the step in packages/core/return-exceptions.json.",
            ]
          : []),
        ...stale,
      ],
    };
  if (!breaks.length) return { result: "return", lines: [] };
  return {
    result: "declared",
    lines: declared.map(
      (e) => `${e.migration} has no direct return, as declared. Go back by ${e.way}: ${e.reason}`,
    ),
  };
}
