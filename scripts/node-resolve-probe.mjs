// SPDX-License-Identifier: AGPL-3.0-only
// Loaded by check-test-scripts.mjs ahead of Playwright's command line (through
// --import), in a process started as run-tests.mjs starts Playwright
// (playwrightLaunch, scripts/browser-environment.mjs): the same Node.js, the
// same command line file, the same NODE_PATH, and no other setting that
// changes how a name resolves, as in the published run. Here it
// resolves the bare name of WEFT_RESOLVE_PROBE ({parent, specifier}) as an
// import and as a require, the two ways Playwright's loader loads a module,
// prints the answers as JSON, and exits before Playwright starts. Resolving
// reads package.json files and follows links; it runs nothing.
import { writeSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

let request;
try {
  request = JSON.parse(process.env.WEFT_RESOLVE_PROBE ?? "");
} catch {
  request = undefined;
}
if (typeof request?.parent !== "string" || typeof request?.specifier !== "string") {
  process.exit(2);
}
const { parent, specifier } = request;
const answer = { probe: true };
try {
  answer.import = { url: import.meta.resolve(specifier, pathToFileURL(parent).href) };
} catch (error) {
  answer.import = { code: String(error?.code) };
}
try {
  answer.require = { path: createRequire(parent).resolve(specifier) };
} catch (error) {
  answer.require = { code: String(error?.code) };
}
writeSync(1, JSON.stringify(answer));
process.exit(0);
