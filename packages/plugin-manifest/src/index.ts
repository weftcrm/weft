// SPDX-License-Identifier: MIT

/**
 * Manifest format 2: the schema, the validator and the plain-language summary.
 * `weft plugin check` is `src/cli.ts`.
 */
export {
  blockSides,
  CONTACT_SLOTS,
  checkValues,
  conditionsOf,
  type Decisions,
  type FieldOrigins,
  type FieldOwners,
  FLOW_CONDITIONS,
  FLOW_LIMITS,
  FLOW_PAGE,
  type Flow,
  type FlowBlock,
  type FlowOutput,
  type FlowState,
  type FlowValues,
  type FlowWhen,
  fieldPersons,
  fieldSteps,
  invalidField,
  MENU_SLOTS,
  type PickedRecord,
  printedParts,
  type SourceSheet,
  shownValues,
  usesStructure,
  VIEW_SLOTS,
  visibleBlocks,
} from "@weft/plugin-ui";
export { type ManifestAbout, PLUGIN_WORKS, type PluginWork } from "./about.ts";
export { type ActionRef, actionRef, parseActionRef } from "./action-ref.ts";
export {
  checkDocumentStyle,
  isWoff2,
  MAX_STYLE_BYTES,
  STYLE_COUNTS,
  STYLE_FUNCTIONS,
  STYLE_LIMITS,
  STYLE_PSEUDO,
  STYLE_UNITS,
  STYLE_VALUES,
  STYLE_WORDS,
} from "./document-style.ts";
export {
  checkDocumentDrawings,
  checkPersonalDocument,
  DOCUMENT_ATTRIBUTES,
  DOCUMENT_LIMITS,
  DOCUMENT_PROBLEMS,
  DOCUMENT_TAGS,
  type DocumentDrawings,
  type DocumentNode,
  type DocumentProblem,
  MAX_DOCUMENT_BYTES,
  MAX_DRAWINGS_BYTES,
  type PersonalDocument,
} from "./document-tree.ts";
export {
  formatManifestIssue,
  isManifestErrorCode,
  type ManifestErrorCode,
  type ManifestIssue,
} from "./errors.ts";
export { MAX_IMPORT_BYTES, MAX_IMPORTS, type ManifestImport } from "./imports.ts";
export {
  type InteractiveCard,
  type InteractiveObject,
  type InteractiveValue,
  MAX_INTERACTIVE_INPUT_BYTES,
  MAX_INTERACTIVE_OUTPUT_BYTES,
} from "./interactive.ts";
export {
  checkManifestJson,
  MAX_MANIFEST_DEPTH,
  parseBoundedJson,
} from "./json.ts";
export {
  type LineCheck,
  type LineField,
  type LineName,
  type LineRow,
  type LineWhen,
  lineText,
} from "./line-check.ts";
export type { McpCard } from "./mcp-schema.ts";
export {
  CAPABILITIES,
  CAPABILITY_PATTERN,
  type CapabilityName,
  EFFECTS,
  type EffectName,
  FIELD_PATH_PATTERN,
  isCapabilityName,
  isDottedName,
  isFieldPath,
  isPluginId,
  MANIFEST_OPS,
  MAX_ACTION_VERSION,
  MAX_MANIFEST_BYTES,
  type ManifestOp,
  RISKS,
  type Risk,
} from "./names.ts";
export {
  type ExportText,
  MAX_PERSON_EXPORT_BYTES,
  PERSON_EXPORT_FILE,
  type PersonExport,
  type PersonExportField,
  type PersonExportRecord,
  type PersonExportWithheld,
} from "./person-export.ts";
export { checkPersonExportFile } from "./person-export-file.ts";
export {
  type DocumentFont,
  MAX_FONT_BYTES,
  type ManifestPersonalDocument,
} from "./personal-documents.ts";
export { readInteractiveValue, readMcpValue } from "./plain.ts";
export {
  type PluginTheme,
  THEME_COLORS,
  THEME_VARIABLES,
  type ThemeColor,
} from "./plugin-theme.ts";
export { MANIFEST_FORMAT_VERSION, MANIFEST_SCHEMA } from "./schema.ts";
export { MAX_SCREENS, type ManifestScreen, screenFile, screenFileProblem } from "./screens.ts";
export {
  isSequenceTriggerFilter,
  type SequenceTriggerFilter,
  type TemporalTrigger,
} from "./sequence.ts";
export { SUMMARY_LANGS, type SummaryLang, summarize } from "./summary.ts";
export { type ManifestTouches, TOUCHED_DATA, TOUCHED_LABELS, type TouchedData } from "./touches.ts";
export {
  type CheckResult,
  type ConsentCopy,
  type ConsentRequest,
  checkManifest,
  checkManifestView,
  checkStoredManifest,
  connectorAssetType,
  engineAtLeast,
  type FieldGrant,
  type FileGrant,
  FLOW_STRUCTURE_ENGINE,
  type ManifestAction,
  type ManifestConnector,
  type ManifestEvent,
  type ManifestGrant,
  type ManifestJob,
  type ManifestView,
  type PluginManifest,
  type PurposeErasure,
  type PurposeErasurePart,
  type PurposeErasureRecord,
  pluginRecordPurposes,
  pluginRecordTypes,
  purposeErasureComplete,
} from "./validate.ts";
