// SPDX-License-Identifier: AGPL-3.0-only
// Chooses the previous program that CI returns to. Reads git only: no
// dependency, no database, no network.
//
//   node packages/core/test/return/pair.ts [COMMIT]
//
// Prints {"previous","candidate","newer","reason"}. See "The pair" in wiki/testing.md.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FOLDER = "packages/core/migrations/";
const FILE = /^(\d{4}_[a-z0-9_]+)\.sql$/;

export interface History {
  /** The version of main just before this commit. */
  parent(commit: string): string | undefined;
  /** Name and content id of each numbered migration, in order. */
  migrations(commit: string): readonly { name: string; blob: string }[];
}

export interface Pair {
  previous: string;
  candidate: string;
  /** The migrations the candidate has and the previous program does not. */
  newer: string[];
  reason: string;
}

/**
 * The last version of main before the change. A change without a migration has nothing to
 * sign, so the check goes further back, to the last version of main before the newest migration.
 * It stays on the first one when that step is declared as one without a direct return.
 */
export function choosePair(
  history: History,
  candidate: string,
  declared: ReadonlySet<string>,
): Pair {
  const now = history.migrations(candidate);
  const before = history.parent(candidate);
  if (!before) throw new Error("The candidate has no earlier version: fetch the whole history");
  const newerThan = (commit: string) => {
    const old = history.migrations(commit);
    for (const [index, { name, blob }] of old.entries())
      if (now[index]?.name !== name || now[index].blob !== blob)
        throw new Error(`Migration ${name} is already on main at ${commit} and cannot change`);
    return now.slice(old.length).map(({ name }) => name);
  };
  const newer = newerThan(before);
  if (newer.length)
    return { previous: before, candidate, newer, reason: "last version before this change" };
  const last = now.at(-1)?.name;
  if (last && declared.has(last))
    return {
      previous: before,
      candidate,
      newer,
      reason: `no new migration, and ${last} is declared without a direct return`,
    };
  for (let commit = history.parent(before); commit; commit = history.parent(commit)) {
    const older = newerThan(commit);
    if (older.length)
      return {
        previous: commit,
        candidate,
        newer: older,
        reason: `no new migration: last version before ${older.join(", ")}`,
      };
  }
  throw new Error("No earlier version with fewer migrations: fetch the whole history");
}

export function gitHistory(root: string): History {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  return {
    // The first parent is main, both for a squashed commit and for the merge
    // commit that GitHub builds to test a pull request.
    parent(commit) {
      const [, first] = git("rev-list", "--parents", "-n", "1", commit).split(" ");
      return first;
    },
    migrations(commit) {
      return git("ls-tree", commit, FOLDER)
        .split("\n")
        .flatMap((line) => {
          const [entry = "", path = ""] = line.split("\t");
          const name = FILE.exec(path.slice(FOLDER.length))?.[1];
          const blob = entry.split(" ")[2];
          return name && blob ? [{ name, blob }] : [];
        });
    },
  };
}

if (import.meta.main) {
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const candidate = execFileSync("git", ["rev-parse", "--verify", process.argv[2] ?? "HEAD"], {
    encoding: "utf8",
  }).trim();
  const declared: { migration: string }[] = JSON.parse(
    readFileSync(new URL("../../return-exceptions.json", import.meta.url), "utf8"),
  );
  const pair = choosePair(
    gitHistory(root),
    candidate,
    new Set(declared.map(({ migration }) => migration)),
  );
  process.stdout.write(`${JSON.stringify(pair)}\n`);
}
