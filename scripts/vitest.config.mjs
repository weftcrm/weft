// SPDX-License-Identifier: AGPL-3.0-only
// The only Vitest configuration of the required suites. scripts/run-tests.mjs
// passes it with --config and names the class in WEFT_TEST_CLASS, so a package's
// own Vitest or Vite configuration is never read. Files come from
// scripts/test-classes.mjs; a run with no test, or with a test marked .only,
// fails.
import { TEST_CLASSES } from "./test-classes.mjs";

const name = process.env.WEFT_TEST_CLASS;
const testClass = Object.hasOwn(TEST_CLASSES, name ?? "") ? TEST_CLASSES[name] : undefined;
if (testClass?.runner !== "vitest") {
  throw new Error(`scripts/vitest.config.mjs: "${name}" is not a Vitest test class`);
}

export default {
  test: {
    include: [...testClass.include],
    exclude: [...testClass.exclude],
    passWithNoTests: false,
    allowOnly: false,
    // A database test takes many round trips, and a machine of the checks can be slow. A test may
    // still ask for more or for less.
    ...(name === "db" ? { testTimeout: 30_000 } : {}),
  },
};
