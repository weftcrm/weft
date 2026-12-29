// SPDX-License-Identifier: AGPL-3.0-only
// What the newer migrations change for the previous program, and who has to know.
//
// A signed return approval can cover additions and new function bodies. Everything else stops the
// previous program at startup (packages/core/src/return-check.ts), so it is a break: it needs a
// bridge release or a restore, and packages/core/return-exceptions.json has to say so.
//
// Some of what an approval covers can still fail in use, with a value or a branch that no rehearsal
// tries: a new body, or a new rule on a table the previous program writes. Each one is a review: the
// same file names the checks that cover it, or says why it is safe.
import type { ReturnApproval } from "../../src/return-approval.ts";
import type { Entry } from "../../src/return-catalog.ts";

/** The catalog of one database after one migration. */
export interface Snapshot {
  /** The migration that ran last. */
  migration: string;
  catalog: readonly Entry[];
  /** "role grant" as in packages/core/src/grants.ts, or "PUBLIC grant". */
  grants: readonly string[];
  /** Of each constraint, index, trigger, rule and column. */
  details?: readonly Detail[];
  /** The rows that the migration changed or deleted, by table. */
  rows?: Readonly<Record<string, number>>;
}

export interface Detail {
  kind: string;
  name: string;
  table: string;
  definition: string;
  /** It cannot refuse or change what the previous program writes. */
  harmless: boolean;
}

export interface Break {
  /** The last migration that changed the object. */
  migration: string;
  /** For example "function weft.quote_page(uuid)". */
  object: string;
  problem: string;
}

/** An approval covers it, but no comparison shows that the previous program still works with it. */
export interface Review extends Break {
  /** The table it is on. None for a function. */
  table?: string;
}

export interface Plan extends Pick<ReturnApproval, "added" | "functions" | "replaced" | "grants"> {
  breaks: Break[];
  reviews: Review[];
  /** The last migration that changed each object, to name one that fails only in use. */
  changed: Record<string, string>;
}

/** What a person checked, declared in the pull request that adds the migration. */
export type Declaration =
  | {
      migration: string;
      /** No direct return: an operator goes back through a bridge release or a restore. */
      way: "bridge" | "restore";
      /** Every break of the migration, as the check names it. */
      breaks: string[];
      reason: string;
    }
  | {
      migration: string;
      way: "direct";
      /** Every review of the migration, as the check names it. */
      reviewed: Reviewed[];
    };

export interface Reviewed {
  object: string;
  /** The checks of checks.ts that use it as the previous program does. */
  checks?: string[];
  /** Why it is safe, where no check can use it. */
  reason?: string;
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

  const plan: Plan = {
    added: [],
    functions: [],
    replaced: [],
    grants: [],
    breaks: [],
    reviews: [],
    changed,
  };
  const refuse = (object: string, problem: string) =>
    plan.breaks.push({ migration: changed[object] ?? last.migration, object, problem });
  const review = (object: string, problem: string, table?: string) =>
    plan.reviews.push({
      migration: changed[object] ?? last.migration,
      object,
      problem,
      ...(table && { table }),
    });
  const details = new Map(last.details?.map((d) => [key(d), d]));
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
      else if (ADDITIONS.has(kind) && name.startsWith("weft.")) {
        plan.added.push({ kind, name, checksum });
        const detail = details.get(object);
        // A table that is new as a whole is out of the reach of the previous program.
        if (kind !== "relation" && !(detail && !old.has(`relation ${detail.table}`)))
          if (!detail?.harmless)
            review(
              object,
              `is new on a table the previous program has: ${detail?.definition ?? "unknown"}`,
              detail?.table,
            );
      } else if (kind === "internal")
        refuse(object, "is a foreign key, with triggers on both sides");
      else refuse(object, "is added, and an approval cannot cover it");
    } else if (is.kind !== "function" || before.length > 1 || after.length > 1)
      refuse(object, "changes");
    else if (was.attributes !== is.attributes) refuse(object, changedAttributes(was, is));
    else if (!is.name.startsWith("weft.")) refuse(object, "changes outside the weft schema");
    else {
      plan.replaced.push({ signature: is.name, from: was.checksum, to: is.checksum });
      review(object, "has a new body");
    }
  }
  for (const { migration, rows = {} } of snapshots.slice(1))
    for (const [table, count] of Object.entries(rows))
      if (old.has(`relation ${table}`)) {
        const object = `rows ${table}`;
        const known = plan.reviews.find((r) => r.object === object);
        // The last migration answers for all of them, as for an object.
        if (known) known.migration = migration;
        else {
          changed[object] = migration;
          review(object, `already there were changed or deleted, ${count} in the rehearsal`, table);
        }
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

const filled = (list: unknown): list is string[] =>
  Array.isArray(list) &&
  list.length > 0 &&
  list.every((item) => typeof item === "string" && item) &&
  new Set(list).size === list.length;
const explained = (reason: unknown) => typeof reason === "string" && reason.trim().length >= 20;

/** The file return-exceptions.json. It throws on anything it does not know. */
export function readDeclarations(json: string, migrations: readonly string[]): Declaration[] {
  const list: Declaration[] = JSON.parse(json);
  if (!Array.isArray(list)) throw new Error("The return declarations are not a list");
  const seen = new Set<string>();
  for (const entry of list) {
    const keys = Object.keys(entry).sort().join();
    const valid =
      entry.way === "direct"
        ? keys === "migration,reviewed,way" &&
          Array.isArray(entry.reviewed) &&
          filled(entry.reviewed.map(({ object }) => object)) &&
          entry.reviewed.every(
            ({ object: _, checks, reason, ...rest }) =>
              !Object.keys(rest).length &&
              (checks !== undefined || reason !== undefined) &&
              (checks === undefined || filled(checks)) &&
              (reason === undefined || explained(reason)),
          )
        : keys === "breaks,migration,reason,way" &&
          ["bridge", "restore"].includes(entry.way) &&
          filled(entry.breaks) &&
          explained(entry.reason);
    if (!valid)
      throw new Error(
        `Invalid return declaration for ${entry.migration}: a step without a direct return needs way (bridge or restore), breaks and a reason, a direct one needs way (direct) and reviewed objects, each with checks or a reason`,
      );
    if (!migrations.includes(entry.migration))
      throw new Error(`Return declaration for ${entry.migration}, which is not a migration`);
    if (seen.has(entry.migration))
      throw new Error(`Two return declarations for ${entry.migration}`);
    seen.add(entry.migration);
  }
  return list;
}

export interface Verdict {
  /**
   * "return": go back directly. "declared": a known step without a direct return. "unreviewed": the
   * previous program can start, but a person has to check something first. "blocked": it cannot start.
   */
  result: "return" | "declared" | "unreviewed" | "blocked";
  /** What blocks, or what was declared. The migration comes first. */
  lines: string[];
  /** The reviewed objects with checks: the rehearsal has to prove that they were used. */
  covered: (Review & { checks: string[] })[];
}

/** Every finding has to be declared, and every declared one has to be there. */
export function judge(
  { breaks, reviews }: Pick<Plan, "breaks" | "reviews">,
  declarations: readonly Declaration[],
  newer: readonly string[],
  checks: readonly string[],
): Verdict {
  const declared = declarations.filter((d) => newer.includes(d.migration));
  const of = (migration: string) => declared.find((d) => d.migration === migration);
  const missing = breaks.filter((b) => {
    const entry = of(b.migration);
    return !entry || entry.way === "direct" || !entry.breaks.includes(b.object);
  });
  const stale = declared.flatMap((entry) => {
    const [names, found] =
      entry.way === "direct"
        ? [entry.reviewed.map(({ object }) => object), reviews]
        : [entry.breaks, breaks];
    return names
      .filter(
        (object) => !found.some((f) => f.migration === entry.migration && f.object === object),
      )
      .map((object) => `${entry.migration} declares ${object}, but the check does not find it.`);
  });
  const unknown = declared.flatMap((entry) =>
    (entry.way === "direct" ? entry.reviewed : []).flatMap(({ object, checks: names = [] }) =>
      names
        .filter((name) => !checks.includes(name))
        .map((name) => `${entry.migration} covers ${object} with "${name}", which is not a check.`),
    ),
  );
  const covered: Verdict["covered"] = [];
  const open: Review[] = [];
  const lines: string[] = [];
  for (const found of reviews) {
    const entry = of(found.migration);
    const known =
      entry?.way === "direct"
        ? entry.reviewed.find(({ object }) => object === found.object)
        : undefined;
    if (!known) open.push(found);
    else {
      if (known.checks) covered.push({ ...found, checks: known.checks });
      lines.push(
        `${found.migration} was reviewed: ${found.object} ${found.problem}. ${[
          known.checks && `Checks: ${known.checks.join(", ")}.`,
          known.reason,
        ]
          .filter(Boolean)
          .join(" ")}`,
      );
    }
  }
  const problems = [
    ...missing.map((b) => `${b.migration} breaks the return: ${b.object} ${b.problem}.`),
    ...(missing.length
      ? [
          "Keep what the previous program uses, or ship a bridge release first. If neither is possible, declare the step in packages/core/return-exceptions.json.",
        ]
      : []),
    ...stale,
    ...unknown,
  ];
  // A step that never goes back directly has nothing to prove about a previous program at work.
  if (breaks.length) {
    if (problems.length) return { result: "blocked", lines: problems, covered: [] };
    return {
      result: "declared",
      lines: declared.flatMap((d) =>
        d.way === "direct"
          ? []
          : [
              `${d.migration} has no direct return, as declared. Go back by ${d.way}: ${d.reason}`,
              ...d.breaks.map((object) => `  ${object}`),
            ],
      ),
      covered: [],
    };
  }
  if (problems.length || open.length)
    return {
      result: "unreviewed",
      lines: [
        ...open.map((r) => `${r.migration} needs a person to check it: ${r.object} ${r.problem}.`),
        ...(open.length
          ? [
              "The rehearsal cannot try every value and every branch. In packages/core/return-exceptions.json name the checks that use it, or explain why it is safe.",
            ]
          : []),
        ...problems,
      ],
      covered,
    };
  return { result: "return", lines, covered };
}
