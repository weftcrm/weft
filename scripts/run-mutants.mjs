// SPDX-License-Identifier: AGPL-3.0-only
// Runs a table of mutants: each row changes files of this checkout, runs the tests that must
// notice and puts the files back. The table is the argument of `runMutants`.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Each row: the edits [file, from, to], where its tests are, and the title that must fail. */
export function runMutants(rows) {
  const wanted = process.argv.slice(2);
  for (const key of wanted) if (!Object.hasOwn(rows, key)) throw new Error(`Unknown row ${key}`);
  const run = ([folder, testClass, file], title) => {
    const { stdout, stderr } = spawnSync(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "--config",
        `${root}scripts/vitest.config.mjs`,
        "--root",
        ".",
        file,
        "-t",
        title,
      ],
      { cwd: root + folder, encoding: "utf8", env: { ...process.env, WEFT_TEST_CLASS: testClass } },
    );
    const output = stdout + stderr;
    if (/Failed Suites|Transform failed/.test(output)) return { output };
    return {
      output,
      failed: /Tests\s+\d+ failed/.test(output),
      passed: /Tests\s+\d+ passed/.test(output),
    };
  };
  /** The tests of a row must pass while its guard is there: a failure says something only then. */
  const sound = new Map();
  let failed = 0;
  for (const key of wanted.length ? wanted : Object.keys(rows)) {
    const [edits, where, title] = rows[key];
    const tests = `${where.join(" ")} ${title}`;
    if (!sound.has(tests)) sound.set(tests, run(where, title).passed === true);
    if (!sound.get(tests)) {
      failed = 1;
      console.log(`BROKEN ${key}: its tests do not pass without the change`);
      continue;
    }
    const names = edits.map(([name]) => name);
    // The list of migrations holds the digest of each one, so it follows a changed one.
    const list = names.some((name) => name.endsWith(".sql"))
      ? ["packages/core/src/manifest.ts"]
      : [];
    const before = new Map(
      [...names, ...list].map((name) => [name, readFileSync(root + name, "utf8")]),
    );
    const after = new Map(before);
    for (const [name, from, to] of edits) {
      const parts = after.get(name).split(from);
      if (parts.length !== 2) throw new Error(`${key}: ${parts.length - 1} places for: ${from}`);
      after.set(name, parts.join(to));
    }
    const digest = (text) => createHash("sha256").update(text).digest("hex");
    for (const manifest of list)
      for (const name of new Set(names))
        after.set(
          manifest,
          after.get(manifest).replace(digest(before.get(name)), digest(after.get(name))),
        );
    const restore = () => before.forEach((text, name) => void writeFileSync(root + name, text));
    const stop = () => {
      restore();
      process.exit(130);
    };
    process.once("SIGINT", stop).once("SIGTERM", stop);
    let result;
    try {
      after.forEach((text, name) => void writeFileSync(root + name, text));
      result = run(where, title);
    } finally {
      restore();
      process.off("SIGINT", stop).off("SIGTERM", stop);
    }
    const { output } = result;
    if (result.failed) {
      console.log(`caught ${key}: ${/Error: ([^\n]{0,140})/.exec(output)?.[1]}`);
      continue;
    }
    failed = 1;
    console.log(result.passed ? `SURVIVED ${key}` : `BROKEN ${key}\n${output.slice(-1500)}`);
  }
  process.exit(failed);
}
