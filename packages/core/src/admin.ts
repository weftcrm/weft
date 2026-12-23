// SPDX-License-Identifier: AGPL-3.0-only
// @weft/core/admin: provisioning and migrations. These need an admin or
// weft_migrator connection, which the app never holds; the CLI (src/cli.ts), the
// install script and the database tests use them.

export {
  assertSequence,
  checksumOf,
  MIGRATION_LOCK,
  type MigrateResult,
  type Migration,
  migrate,
} from "./migrate.ts";
export {
  loadMigrations,
  loadShippedMigrations,
  manifestProblems,
  migrationsDirectory,
} from "./migration-files.ts";
export {
  type PurposeDeclaration,
  PurposeRestoreClosed,
  type RightsReplica,
  replayRights,
  replicateRights,
} from "./restore.ts";
export { coreStores } from "./rights.ts";
export {
  provisionDatabase,
  provisionRoles,
  type RoleNames,
  WEFT_ROLE_NAMES,
  withAdvisoryLock,
} from "./roles.ts";
