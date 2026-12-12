// SPDX-License-Identifier: AGPL-3.0-only
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("refuses a configured web server startup without a valid verifier URL", () => {
  const invalid = "invalid-verifier-fixture";
  for (const [jobsUrl, reason] of [
    ["", "is required for official plugin verification"],
    [invalid, "must be a PostgreSQL connection URL"],
  ] as const) {
    const child = spawnSync(process.execPath, ["server.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        NODE_ENV: "production",
        PORT: "3100",
        WEFT_DATABASE_URL: "postgres://weft_runtime@127.0.0.1/weft",
        WEFT_JOBS_DATABASE_URL: jobsUrl,
      },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(child.status).toBe(1);
    expect(child.stderr.split("\n").find((line) => line.startsWith("Error:"))).toBe(
      `Error: WEFT_JOBS_DATABASE_URL ${reason}`,
    );
    expect(child.stderr.includes(invalid)).toBe(false);
  }
});
