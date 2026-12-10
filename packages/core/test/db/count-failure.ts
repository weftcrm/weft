// SPDX-License-Identifier: AGPL-3.0-only
// A separate app process for the lockout tests: it opens its own runtime pool,
// counts one wrong password for one address through the core, prints the answer
// (a count and a boolean, nothing else) and exits.
import { createPool, credentialVersionOf, recordSignInFailure } from "../../src/index.ts";

const pool = createPool(process.env.WEFT_DATABASE_URL ?? "");
try {
  const email = process.env.WEFT_TEST_EMAIL ?? "";
  // As sign-in does: the person read for the address before the password check.
  const holder = await credentialVersionOf(pool, email);
  const counted = await recordSignInFailure(pool, process.env.WEFT_COMPANY_ID ?? "", email, holder);
  process.stdout.write(
    `${JSON.stringify({ failures: counted.failures, locked: counted.locked })}\n`,
  );
} finally {
  await pool.end();
}
