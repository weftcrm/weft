// SPDX-License-Identifier: AGPL-3.0-only
// The two halves of the database tests, which CI runs in parallel jobs
// (WEFT_TEST_HALF, scripts/run-tests.mjs). The assignment is this file's own,
// so that a half can compare the files that ran with the files it had to run.
// Changes here need the owner's review (see .github/CODEOWNERS).

/** The names of the halves, as CI's matrix has them. */
export const HALVES = Object.freeze(["1", "2"]);

/**
 * The paths of `files` (`{ path, size }`) that the half `half` runs. The files
 * are sorted, the largest first and by path when they are as large, and dealt
 * 1, 2, 2, 1: the size stands for the time a file takes. Every file is in
 * exactly one half, whatever the list and its order are.
 */
export function halfOf(files, half) {
  const at = HALVES.indexOf(half);
  if (at < 0) throw new Error(`unknown half "${half}"`);
  return files
    .toSorted((a, b) => b.size - a.size || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .filter((_, i) => [0, 1, 1, 0][i % 4] === at)
    .map((file) => file.path);
}
