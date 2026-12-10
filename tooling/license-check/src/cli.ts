// SPDX-License-Identifier: AGPL-3.0-only
import { checkRepository } from "./check.ts";

const root = process.argv[2] ?? process.cwd();

let result: Awaited<ReturnType<typeof checkRepository>>;
try {
  result = await checkRepository(root);
} catch (error) {
  console.error(`Licence check could not run: ${(error as Error).message}`);
  process.exit(2);
}

if (result.mitRoots.length === 0) {
  console.error(
    "No MIT paths in license-policy.json: the licence boundary has nothing to protect.",
  );
  process.exit(2);
}

if (result.errors.length > 0) {
  console.error(`Licence check failed with ${result.errors.length} error(s):`);
  for (const error of result.errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `Licence check passed: ${result.checkedFiles} source files, MIT paths: ${result.mitRoots.join(", ")}.`,
);
