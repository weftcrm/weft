// SPDX-License-Identifier: AGPL-3.0-only
// @weft/core: what the app uses at run time. Admin operations (provisioning and
// migrations) are in "@weft/core/admin"; the database test harness is in
// "@weft/core/testing".
import pg from "pg";
import { RUNTIME_ROLE } from "./roles.ts";
import { assertRuntimeConnection } from "./session.ts";

export {
  ACTION_ID,
  type ActionCall,
  type ActionData,
  type ActionInfo,
  type ActionOutcome,
  type Actor,
  actionRef,
  actorName,
  GRANT_OPERATIONS,
  GRANT_SCOPES,
  type GrantNeed,
  type GrantOperation,
  type GrantScope,
  MAX_ACTION_VERSION,
  MAX_KEEP_DAYS,
  type PersonActor,
  parseActionRef,
  type SystemActor,
  type Target,
  type UndoDeclaration,
  VIAS,
  type Via,
} from "./actions.ts";
export {
  ActionDeniedError,
  ActionFailedError,
  type ActionRequest,
  DISK_REFUSALS,
  isDiskRefusal,
  readInstallation,
} from "./audit.ts";
export type { AuthorizationContext, Decision, DenialReason } from "./authorize.ts";
export {
  type ContactRelationChange,
  type ContactRelations,
  contactRelationChange,
  contactRelationCursor,
  contactRelationSearch,
  type RelationDirection,
  type RelationType,
  readContactRelations,
  setContactRelation,
} from "./contact-relations.ts";
export {
  type BecameCustomerOutput,
  CONTACT_STATUS_COLOURS,
  CONTACT_STATUS_DIRECTIONS,
  CONTACT_STATUS_LIMITS,
  CONTACT_STATUS_TYPES,
  type ContactStatus,
  type ContactStatusChange,
  type ContactStatusColour,
  type ContactStatusDirection,
  ContactStatusInputError,
  type ContactStatusProblem,
  type ContactStatusType,
  type ContactStatusView,
  contactStatusIdFromSeed,
  createContactStatus,
  editContactStatus,
  isContactStatusColour,
  isContactStatusDirection,
  isContactStatusType,
  managesContactStatuses,
  markContactCustomer,
  moveContactStatus,
  type NewContactStatus,
  READY_CONTACT_STATUSES,
  type ReadyContactStatus,
  readContactStatus,
  readContactStatuses,
  type StatusChangeInput,
  type StatusChangeOutput,
  type StatusCreation,
  type StatusEditInput,
  type StatusMoveInput,
  type StatusMoveOutput,
  setContactStatus,
  statusCreation,
  statusLabel,
} from "./contact-statuses.ts";
export {
  addContactNote,
  CONTACT_FIELDS,
  CONTACT_KINDS,
  CONTACT_LIMITS,
  CONTACT_LIST_SIZE,
  CONTACT_SLOTS,
  CONTACT_SOURCES,
  type ContactChannel,
  type ContactCreation,
  type ContactDetail,
  type ContactField,
  type ContactFilters,
  type ContactInput,
  ContactInputError,
  type ContactKind,
  type ContactNote,
  type ContactPage,
  type ContactProblem,
  type ContactRow,
  type ContactSlot,
  type ContactSource,
  contactIdFromSeed,
  contactInput,
  createContact,
  isContactKind,
  isContactSource,
  type NewContact,
  type NoteInput,
  normalizeContactEmail,
  normalizeContactName,
  normalizeContactPhone,
  noteBody,
  readContact,
  readContactPage,
  readContactSites,
  readContacts,
} from "./contacts.ts";
export { COMPANY_SETTING, withCompany } from "./context.ts";
export {
  ACCOUNT_UNLOCKED_REF,
  authorize,
  CONTACT_BECAME_CUSTOMER_REF,
  CONTACT_CREATED_REF,
  CONTACT_MERGED_REF,
  CONTACT_NOTE_ADDED_REF,
  CONTACT_STATUS_CHANGED_REF,
  CONTACT_STATUS_CREATED_REF,
  CONTACT_STATUS_EDITED_REF,
  CONTACT_STATUS_MOVED_REF,
  CONTACT_UNMERGED_REF,
  CORE_ACTIONS,
  type CountedCheck,
  DISK_CAP_AUTHORISED_REF,
  type DiskCapInput,
  INSTALL_CODE_ISSUED_REF,
  INSTALLED_REF,
  INSTALLER,
  LOCKED_BODY,
  LOCKOUT_SETTINGS_CHANGED_REF,
  OWNER_CREATED_REF,
  OWNER_SETTINGS,
  PASSWORD_CHANGE_REFUSED_REF,
  PASSWORD_CHANGED_REF,
  PASSWORD_RESET_COMPLETED_REF,
  PASSWORD_RESET_JOB,
  PASSWORD_RESET_REQUESTED_REF,
  PERSON_CREATED_REF,
  PERSON_DEACTIVATED_REF,
  PERSON_REACTIVATED_REF,
  PERSON_ROLES_SET_REF,
  PERSON_SECOND_FACTOR_RESET_REF,
  PERSON_SITES_SET_REF,
  performAction,
  ROLE_SECOND_FACTOR_SET_REF,
  recordInstallation,
  SIGN_IN,
  SIGN_IN_PASSWORD_REFUSED_REF,
  SITE_CREATED_REF,
  TWO_FACTOR_CODE_REFUSED_REF,
  TWO_FACTOR_ENROLLED_REF,
  TWO_FACTOR_ENROLMENT_REFUSED_REF,
  TWO_FACTOR_RECOVERY_USED_REF,
  TWO_FACTOR_VERIFIED_REF,
} from "./core-actions.ts";
export {
  assertDiskAdmits,
  authoriseDiskCap,
  DISK_ALERT_VARIABLE,
  DISK_DEFAULTS,
  type DiskBudget,
  DiskCapReachedError,
  type DiskCapRefusal,
  type DiskCapResult,
  type DiskStatus,
  type GrowthKind,
  MAX_DISK_CAP_BYTES,
  managesDiskCap,
  readDiskBudget,
} from "./disk.ts";
export {
  type ContactDuplicates,
  type ContactMerge,
  checkContactDuplicates,
  DUPLICATE_CHECK_BUDGET,
  DUPLICATE_PHONE_DIGITS,
  type DuplicateCheck,
  type DuplicateProbe,
  type DuplicateProbeValues,
  duplicateNameKey,
  duplicatePhoneKey,
  duplicateProbeValues,
  type HiddenDuplicate,
  type MergedContact,
  type MergeInput,
  mergeContacts,
  readContactDuplicates,
  readContactMerges,
  type SeenContactDuplicate,
  type SeenDuplicate,
  unmergeContacts,
} from "./duplicates.ts";
export {
  attachmentHeaders,
  cleanFileName,
  FILE_LIMITS,
  FILE_MEDIA_TYPES,
  FileInputError,
  type FileMediaType,
  type FileProblem,
  mediaTypeOf,
} from "./file-limits.ts";
export {
  assertFileRoot,
  assertUploadRoom,
  attachContactFile,
  type ContactFileCapabilityRow,
  type ContactFileRow,
  capabilityTokenHash,
  contactFilesAvailable,
  createContactFileCapability,
  FileStoreError,
  fileObjectPath,
  fileRoot,
  newCapabilityToken,
  type OpenedFile,
  openContactFileDownload,
  publishStoredFile,
  readContactFileCapabilities,
  readContactFiles,
  receiveContactUpload,
  removeContactFile,
  restoreContactFile,
  revokeContactFileCapability,
  type StoredUpload,
  sweepStoredFiles,
} from "./files.ts";
export { FIXTURE_COMPANY_NAME, loadFixture } from "./fixture.ts";
export { INTENDED_GRANTS } from "./grants.ts";
export {
  type ClaimedEffect,
  type ClaimedJob,
  deliverOneEffect,
  deliverPendingEffects,
  type EffectAdapter,
  type EffectDelivery,
  type EffectOptions,
  type EffectPlan,
  type EffectWindow,
  enqueuePing,
  type JobHandler,
  type JobHandlers,
  type PreparedRequest,
  readLatestPing,
  runOnce,
  runWorker,
  type WorkOptions,
  type WorkResult,
} from "./jobs.ts";
export {
  changeLockoutSettings,
  changePassword,
  checkLockoutSettings,
  type FailureOutput,
  isAccountLocked,
  isCompanyOwner,
  LOCKED_SQLSTATE,
  LOCKOUT_BOUNDS,
  LOCKOUT_DEFAULTS,
  type LockedAccount,
  type LockoutSettings,
  lockedAccounts,
  lockoutSettingsFor,
  type PasswordChangeRefusal,
  type PasswordChangeResult,
  RECENT_SECOND_FACTOR_MINUTES,
  readLockoutSettings,
  recordSignInFailure,
  unlockAccount,
} from "./lockout.ts";
export {
  mailAdapter,
  mailOfEffect,
} from "./mail/effects.ts";
export {
  accountLockedMail,
  type OutgoingMail,
  passwordResetMail,
  renderMail,
} from "./mail/message.ts";
export {
  ALLOWLIST_VARIABLE,
  isAllowedRecipient,
  isBareAddress,
  MailConfigError,
  type MailSettings,
  readAllowList,
  readMailSettings,
  SMTP_VARIABLES,
  type SmtpSecurity,
} from "./mail/settings.ts";
export {
  type DriverOptions,
  MailNotSentError,
  MailOutcomeUnknownError,
  MailRefusedError,
  type SendOptions,
  type SmtpDriver,
  type SmtpStage,
  smtpDriver,
} from "./mail/smtp.ts";
export { type MailSetup, mailFromEnvironment, mailSetup } from "./mail/worker.ts";
export { MIGRATIONS, type MigrationEntry } from "./manifest.ts";
export {
  CompanySetUpError,
  createOwner,
  INSTALL_CODE_VALID_HOURS,
  InstallCodeRefusedError,
  isCompanySetUp,
  issueInstallCode,
  type NewOwner,
  normalizeEmail,
  normalizeInstallCode,
  type PasswordHasher,
} from "./owner.ts";
export {
  type CredentialHolder,
  checkLinkBase,
  completePasswordReset,
  credentialVersionOf,
  hashResetToken,
  isResetLinkUsable,
  issueRequestedReset,
  normalizeResetToken,
  passwordResetJobs,
  RESET_LINK_VALID_MINUTES,
  RESET_MAIL_LOCALES,
  RESET_REQUEST_MAX_AGE_MINUTES,
  RESET_TOKEN,
  RESET_TOKEN_PREFIX,
  type ResetCompletedInput,
  type ResetLinkKey,
  type ResetMailLocale,
  type ResetRequest,
  type ResetRequestedInput,
  type ResetResult,
  requestPasswordReset,
  resetLink,
  resetLinkKey,
  resetToken,
} from "./password-reset.ts";
export {
  AUTH_SCHEMA,
  BUSINESS_ROLE,
  INDEXER_ROLE,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  ROLES,
  RUNTIME_ROLE,
  type WeftRole,
} from "./roles.ts";
export {
  assertRuntimeConnection,
  runtimeConnectionProblems,
  type SessionGrant,
  sessionGrants,
  UnsafeConnectionError,
} from "./session.ts";
export {
  type FirstFactor,
  type SecondFactorFacts,
  type Standing,
  secondFactorNeeded,
  sessionStanding,
  standingOf,
} from "./standing.ts";
export { type DatabaseStatus, readDatabaseStatus } from "./status.ts";
export {
  type Bundle,
  bundlesOffer,
  createPerson,
  createSite,
  deactivatePerson,
  EmailTakenError,
  type NewPerson,
  type PersonAccess,
  READY_ROLES,
  type Role,
  type RoleRequirement,
  reactivatePerson,
  readBundles,
  readRoleRequirements,
  readRoles,
  readSites,
  readTeam,
  readTeamAccess,
  resetSecondFactor,
  type Site,
  setPersonRoles,
  setPersonSites,
  setRoleSecondFactor,
  type TeamMember,
} from "./team.ts";
export {
  ENROLMENT_VALID_MINUTES,
  type EnrolmentAsker,
  type EnrolmentOffer,
  type EnrolmentResult,
  enrolTwoFactor,
  normalizeRecoveryCode,
  normalizeTotpCode,
  offerEnrolment,
  RECOVERY_CODE_COUNT,
  readTwoFactorState,
  reopenEnrolment,
  type SessionStep,
  type StepRefusal,
  type StepResult,
  TOTP,
  TOTP_ATTEMPT_BUDGET,
  TwoFactorKeyError,
  type TwoFactorKeys,
  type TwoFactorState,
  totpCode,
  totpStep,
  twoFactorKeys,
  useRecoveryCode,
  verifyTotpCode,
} from "./two-factor.ts";

export interface PoolOptions {
  /** The role every connection must be: weft_runtime (default), weft_jobs, weft_business or weft_indexer. */
  role?: string;
  /** Longest wait for a connection, new or from a full pool. */
  connectionTimeoutMillis?: number;
  /** Longest run of one statement, enforced by the server; 0 for none. */
  statementTimeoutMillis?: number;
  /** Longest wait for one query, enforced by the client when the server stops answering. */
  queryTimeoutMillis?: number;
  /** Called when an idle connection fails, for example when the server restarts. */
  onIdleError?: (error: Error) => void;
  /** Most connections open at once. Defaults to 10. */
  max?: number;
}

/** The waits of the runtime pool, so a database that stops answering fails fast. */
export const POOL_TIMEOUTS = Object.freeze({
  connectionTimeoutMillis: 5_000,
  statementTimeoutMillis: 10_000,
  queryTimeoutMillis: 15_000,
});

function logIdleError(error: Error): void {
  // The message of a pg error names no password or connection string.
  console.error(`weft: an idle database connection failed: ${error.message}`);
}

/**
 * A connection pool for a runtime role. Every new connection must pass the runtime
 * check (session.ts) before anyone uses it, so a misconfigured connection string
 * that names a privileged role fails instead of running queries. Every wait is
 * bounded, and a connection that fails while idle is logged and replaced, not
 * thrown as an unhandled error.
 */
export function createPool(connectionString: string, options: PoolOptions = {}): pg.Pool {
  const role = options.role ?? RUNTIME_ROLE;
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    application_name: "weft",
    keepAlive: true,
    connectionTimeoutMillis:
      options.connectionTimeoutMillis ?? POOL_TIMEOUTS.connectionTimeoutMillis,
    statement_timeout: options.statementTimeoutMillis ?? POOL_TIMEOUTS.statementTimeoutMillis,
    query_timeout: options.queryTimeoutMillis ?? POOL_TIMEOUTS.queryTimeoutMillis,
    onConnect: (client) => assertRuntimeConnection(client, role),
  });
  const onIdleError = options.onIdleError ?? logIdleError;
  pool.on("error", (error) => onIdleError(error));
  return pool;
}

export {
  ACTIVITY_KINDS,
  ACTIVITY_TITLE_LIMIT,
  type Activity,
  type ActivityInput,
  ActivityInputError,
  type ActivityKind,
  type Agenda,
  activityInput,
  addContactActivity,
  adjacentAgendaDay,
  agendaDay,
  type ContactActivities,
  changeContactTask,
  readAgenda,
  readContactActivities,
  type TaskChange,
  taskChangeInput,
} from "./activities.ts";
export {
  type ContactCustomSettings,
  type ContactCustomView,
  type ContactIndexField,
  type ContactIndexMatch,
  type ContactIndexMode,
  type CustomField,
  type CustomFieldAccess,
  customFieldAccess,
  publishContactFields,
  readContactCustomFields,
  readContactCustomSettings,
  requestContactIndex,
  searchContactIndex,
  setContactCustomValue,
} from "./contact-custom.ts";
export {
  type ActorHistory,
  AUDIT_REASON_LIMIT,
  changeContactPhone,
  HistoryInputError,
  type HistoryKind,
  historyKind,
  maySearchAudit,
  type RecordHistory,
  readRecordHistory,
  searchAuditActor,
  securityReason,
  undoHistory,
} from "./history.ts";
export {
  type ContractRecord,
  listContractRecords,
  type RecordCommand,
  RecordInputError,
  type RecordProblem,
  type RecordsPage,
  type RecordTypesView,
  type RecordVersion,
  readContractRecord,
  readRecordTypes,
  recordCommand,
  writeRecordContract,
} from "./records.ts";
