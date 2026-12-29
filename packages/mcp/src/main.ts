// SPDX-License-Identifier: AGPL-3.0-only
import { ASSISTANT_ROLE, checkReturnStartup, createPool } from "@weft/core/mcp";
import { endpoint } from "./server.ts";

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new Error("Missing " + name);
  return value;
}
const pool = createPool(setting("WEFT_ASSISTANT_DATABASE_URL"), {
  role: ASSISTANT_ROLE,
  max: 10,
  onIdleError: () => console.error("Assistant database unavailable"),
});
await checkReturnStartup(pool);
endpoint(
  pool,
  setting("WEFT_COMPANY_ID"),
  setting("WEFT_BASE_URL"),
  setting("WEFT_EDGE_SECRET"),
).listen(3000, "0.0.0.0");
