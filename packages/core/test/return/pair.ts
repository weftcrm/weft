// SPDX-License-Identifier: AGPL-3.0-only
// Chooses the previous program that CI returns to, and the declarations that count. Reads git
// only: no dependency, no database, no network.
//
//   node packages/core/test/return/pair.ts [COMMIT]
//
// Prints {"previous","candidate","newer","reason"}. See "The pair" in wiki/testing.md.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { type Declaration, readDeclarations } from "./plan.ts";

const FOLDER = "packages/core/migrations/";
export const DECLARATIONS = "packages/core/return-exceptions.json";
const FILE = /^(\d{4}_[a-z0-9_]+)\.sql$/;

/** Name and git content id of a numbered migration. */
export interface Shipped {
  name: string;
  blob: string;
}

export interface History {
  /** The version of main just before this commit. */
  parent(commit: string): string | undefined;
  /** The numbered migrations, in order. */
  migrations(commit: string): readonly Shipped[];
  /** The text of return-exceptions.json, if that version has it. */
  declarations(commit: string): string | undefined;
}

export interface Pair {
  previous: string;
  candidate: string;
  /** The migrations the candidate has and the previous program does not. */
  newer: string[];
  reason: string;
  declarations: Declaration[];
}

/**
 * What the change may declare. For a migration already on main only the declaration on main counts:
 * its pull request was checked with that one. The first version of the file is the exception.
 */
export function declarationsFor(history: History, before: string, candidate: string) {
  const names = (commit: string) => history.migrations(commit).map(({ name }) => name);
  const now = readDeclarations(history.declarations(candidate) ?? "[]", names(candidate));
  const text = history.declarations(before);
  if (text === undefined) return { all: now, onMain: [] };
  const shipped = names(before);
  const onMain = readDeclarations(text, shipped);
  for (const name of shipped) {
    const [old, next] = [onMain, now].map((list) => list.find((d) => d.migration === name));
    if (!isDeepStrictEqual(old, next))
      throw new Error(
        `The return declaration of ${name} cannot be ${old ? (next ? "changed" : "removed") : "added"}: that migration is already on main`,
      );
  }
  return { all: now, onMain };
}

/**
 * The last version of main before the change. A change without a migration has nothing to
 * sign, so the check goes further back, to before the last version of main that added migrations,
 * and takes all of them. It stays on the first one when main declares that one of them has no
 * direct return: then the change itself can still be rehearsed.
 */
export function choosePair(history: History, candidate: string): Pair {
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
  const added = newerThan(before);
  const { all: declarations, onMain } = declarationsFor(history, before, candidate);
  const pair = (previous: string, newer: string[], reason: string): Pair => ({
    previous,
    candidate,
    newer,
    reason,
    declarations,
  });
  if (added.length)
    return pair(
      before,
      added,
      `the last version before this change, which adds ${added.join(", ")}`,
    );
  for (let commit = history.parent(before); commit; commit = history.parent(commit)) {
    const group = newerThan(commit);
    if (!group.length) continue;
    const closed = onMain.filter((d) => d.way !== "direct" && group.includes(d.migration));
    if (closed.length)
      return pair(
        before,
        [],
        `the last version before this change, which adds no migration. Going further back is not possible: main declares that ${closed.map((d) => d.migration).join(", ")} has no direct return`,
      );
    return pair(
      commit,
      group,
      `this change adds no migration, so the last version before ${group.join(", ")}`,
    );
  }
  throw new Error("No earlier version with fewer migrations: fetch the whole history");
}

/** What an image says it is: its commit, and the migrations it holds. */
export interface Contents {
  commit: string;
  migrations: readonly Shipped[];
}
/** Why an image is not the release of `commit`. The name it was given proves nothing. */
export function identityProblem(
  found: Contents,
  commit: string,
  history: Pick<History, "migrations">,
): string | undefined {
  if (found.commit !== commit)
    return `it says it is ${found.commit || "no commit"}, and the pair needs ${commit}`;
  const wanted = history.migrations(commit);
  for (let index = 0; index < Math.max(wanted.length, found.migrations.length); index++) {
    const [want, have] = [wanted[index], found.migrations[index]];
    if (want?.name !== have?.name || want?.blob !== have?.blob)
      return `it has ${have?.name ?? "no migration"} where ${commit} has ${want?.name ?? "none"}${want?.name === have?.name ? " with another content" : ""}`;
  }
  return undefined;
}

export function gitHistory(root: string): History {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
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
    declarations(commit) {
      return git("ls-tree", commit, DECLARATIONS)
        ? git("show", `${commit}:${DECLARATIONS}`)
        : undefined;
    },
  };
}

/** The pair for a commit of the repository that holds `directory`. */
export function pairOf(directory: string, commit = "HEAD") {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  const history = gitHistory(git("rev-parse", "--show-toplevel"));
  return { history, ...choosePair(history, git("rev-parse", "--verify", `${commit}^{commit}`)) };
}

if (import.meta.main) {
  const summary = (text: string) => {
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### The pair\n\n${text}\n\n`);
  };
  try {
    const { previous, candidate, newer, reason } = pairOf(process.cwd(), process.argv[2]);
    summary(`\`${previous}\` → \`${candidate}\`\n\nChosen: ${reason}.`);
    process.stdout.write(`${JSON.stringify({ previous, candidate, newer, reason })}\n`);
  } catch (error) {
    summary(`No pair: ${(error as Error).message}.`);
    throw error;
  }
}
