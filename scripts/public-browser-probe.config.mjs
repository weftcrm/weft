// SPDX-License-Identifier: AGPL-3.0-only
// The Playwright configuration of the public job's probe: the trusted smoke
// test, from the trusted copy of the repository, run by
// scripts/public-browser-sandbox.sh as its own user against the app the
// sandbox serves on 127.0.0.1:3100. Nothing here comes from the checkout
// under test: the test files are the trusted copy's *.public.browser.test.ts of
// apps/web, and Playwright, its browser and this file are installed from the
// trusted copy too. It starts no server: the sandbox already serves the app.
//
// WEFT_PROBE_PACKAGE names the trusted apps/web; WEFT_PROBE_OUT the folder the
// probe writes: report.json, the HTML report in report/, and each test's
// screenshot and trace in output/. That folder is what the artefact keeps,
// once scripts/collect-browser-report.py has copied it out and
// scripts/scan-browser-artefact.mjs has found no credential in it.
import { isAbsolute, join } from "node:path";

const packageDir = process.env.WEFT_PROBE_PACKAGE ?? "";
const out = process.env.WEFT_PROBE_OUT ?? "";
if (!isAbsolute(packageDir) || !isAbsolute(out)) {
  throw new Error(
    "scripts/public-browser-probe.config.mjs: WEFT_PROBE_PACKAGE and WEFT_PROBE_OUT must be absolute folders",
  );
}

export default {
  testDir: packageDir,
  testMatch: "test/browser/**/*.public.browser.test.ts",
  outputDir: join(out, "output"),
  // Under CI Playwright would copy the commit (its author's name and email,
  // subject and body) and the change's git diff into the reports by default.
  // The artefact keeps none of it.
  captureGitInfo: { commit: false, diff: false },
  forbidOnly: true,
  retries: 0,
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: [
    ["list"],
    ["json", { outputFile: join(out, "report.json") }],
    ["html", { outputFolder: join(out, "report"), open: "never" }],
  ],
  use: {
    baseURL: "http://127.0.0.1:3100",
    screenshot: { mode: "on", fullPage: true },
    // No copy of the test sources inside the trace.
    trace: { mode: "on", sources: false },
    video: "off",
  },
  projects: [{ name: "chromium", use: { browserName: "chromium", headless: true } }],
};
