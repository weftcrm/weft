// SPDX-License-Identifier: AGPL-3.0-only
// How the guards read a package script's arguments: scripts/check-test-scripts.mjs
// checks the guarded test scripts with it, and the CI workflow test in
// tooling/test-guards reads their --require values with it, so both see the
// same words the shell would pass to scripts/run-tests.mjs.

/**
 * Splits a script into words the way the shell would, for scripts that already
 * passed the shell-operator check: a quoted word must be a whole word, so quotes
 * cannot glue two words together.
 * @param {string} script
 * @returns {string[] | undefined} the words, or undefined when quoting is not of whole words
 */
export function words(script) {
  const result = [];
  let i = 0;
  while (i < script.length) {
    if (script[i] === " ") {
      i++;
      continue;
    }
    let word;
    if (script[i] === '"' || script[i] === "'") {
      const end = script.indexOf(script[i], i + 1);
      if (end === -1) return undefined;
      word = script.slice(i + 1, end);
      i = end + 1;
      if (i < script.length && script[i] !== " ") return undefined;
    } else {
      const end = script.indexOf(" ", i);
      word = script.slice(i, end === -1 ? script.length : end);
      i = end === -1 ? script.length : end;
      if (/["']/.test(word)) return undefined;
    }
    result.push(word);
  }
  return result;
}
