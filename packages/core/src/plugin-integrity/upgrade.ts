// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from "node:util";
import type { PluginManifest } from "@weft/plugin-manifest";

// This is the plugin contract version, independent of the build commit.
/** Raised to 0.1.1 for flow conditions, people, sheet reads, catalogue picks and proposals. */
export const PLUGIN_ENGINE = "0.1.1";

function compare(left: number[], right: number[]) {
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

/** Input is already validated against VERSION_RANGE_PATTERN. */
export function supportsEngine(range: string) {
  const version = PLUGIN_ENGINE.split(".").map(Number);
  if (range.startsWith(">")) {
    return range.split(" ").every((bound) => {
      const delta = compare(
        version,
        bound
          .replace(/^[<>]=?/, "")
          .split(".")
          .map(Number),
      );
      return delta === 0 ? bound.includes("=") : bound.startsWith(">") ? delta > 0 : delta < 0;
    });
  }
  const parts = range.replace(/^\^/, "").split(".").map(Number);
  if (!range.startsWith("^")) return parts.every((n, i) => version[i] === n);
  const first = parts.findIndex((n) => n !== 0);
  return (
    compare(version, parts) >= 0 &&
    parts.slice(0, first < 0 ? parts.length : first + 1).every((n, i) => version[i] === n)
  );
}

const ERASE_RANK = { none: 0, parts: 1, record: 2 } as const;
const sameOwner = (
  left: { owner?: string; person?: string; file?: true },
  right: { owner?: string; person?: string; file?: true },
) => left.owner === right.owner && left.person === right.person && left.file === right.file;

/** Whether a value that the export of a person showed is not shown any more, or belongs to others. */
function exportHides(before: PluginManifest, after: PluginManifest) {
  const shown = (manifest: PluginManifest) =>
    (manifest.data.personExport?.records ?? []).flatMap((record) =>
      record.fields.map((field) =>
        JSON.stringify([
          record.resource,
          field.path,
          field.owner ?? record.owner,
          field.when?.path,
          field.when?.is,
        ]),
      ),
    );
  const next = new Set(shown(after));
  return shown(before).some((field) => !next.has(field));
}

/**
 * Compare two purpose erasure declarations. An update may add types, entries and
 * parts, or erase more (none, then parts, then the whole record). Anything else is
 * weaker and needs the owner's review at the update. So does a card that hides from the export
 * of a person a value that it showed.
 */
export function erasureUpgrade(
  before: PluginManifest,
  after: PluginManifest,
): "same" | "stricter" | "weaker" {
  const old = before.data.purposeErasure?.records ?? [];
  const next = after.data.purposeErasure?.records ?? [];
  if (before.data.purposeErasure && !after.data.purposeErasure) return "weaker";
  if (exportHides(before, after)) return "weaker";
  let changed = old.length !== next.length;
  for (const record of old) {
    const match = next.find((n) => n.resource === record.resource && n.purpose === record.purpose);
    if (!match) return "weaker";
    if (ERASE_RANK[match.erase] < ERASE_RANK[record.erase]) return "weaker";
    if (match.erase === record.erase) {
      if (record.erase === "record" && !sameOwner(record, match)) return "weaker";
      if (record.erase === "parts") {
        for (const part of record.parts ?? []) {
          const kept = match.parts?.find((p) => p.path === part.path);
          if (!kept || !sameOwner(part, kept)) return "weaker";
        }
        if ((match.parts?.length ?? 0) !== (record.parts?.length ?? 0)) changed = true;
      }
    } else changed = true;
  }
  return changed ? "stricter" : "same";
}

export function additiveUpgrade(before: PluginManifest, after: PluginManifest) {
  return (
    before.id === after.id &&
    (!before.data.consentEvidence ||
      isDeepStrictEqual(before.data.consentEvidence, after.data.consentEvidence)) &&
    Object.entries(before.data.companySchemas ?? {}).every(
      ([key, schema]) =>
        isDeepStrictEqual(schema, after.data.companySchemas?.[key]) ||
        (schema.scope === "company" &&
          schema.access === undefined &&
          isDeepStrictEqual({ ...schema, access: "owner" }, after.data.companySchemas?.[key])),
    ) &&
    before.publisher === after.publisher &&
    isDeepStrictEqual(before.providesCapabilities, after.providesCapabilities) &&
    before.data.adds.recordTypes.every((type) => after.data.adds.recordTypes.includes(type)) &&
    (before.data.adds.numberSeries ?? []).every((series) =>
      after.data.adds.numberSeries?.includes(series),
    ) &&
    (before.data.adds.companyRecordTypes ?? []).every(
      (type) =>
        after.data.adds.companyRecordTypes?.includes(type) &&
        before.data.companySchemas?.[type]?.scope === after.data.companySchemas?.[type]?.scope,
    ) &&
    before.data.adds.lineKinds.every((kind) =>
      // The rules of a checked kind may change; whether it is checked may not.
      after.data.adds.lineKinds.some((next) =>
        isDeepStrictEqual(kind, kind.check && next.check ? { ...next, check: kind.check } : next),
      ),
    ) &&
    before.data.grants.every(
      (grant) =>
        (!before.data.adds.recordTypes.includes(grant.resource) &&
          !before.data.adds.companyRecordTypes?.includes(grant.resource)) ||
        after.data.grants.some(
          (next) =>
            next.resource === grant.resource &&
            next.op === grant.op &&
            "fields" in grant &&
            "fields" in next &&
            grant.fields.every((field) => next.fields.includes(field)),
        ),
    ) &&
    before.actions.every(
      (action) =>
        !action.record ||
        after.actions.some(
          (next) =>
            next.id === action.id &&
            next.version === action.version &&
            isDeepStrictEqual(action.record, next.record),
        ),
    )
  );
}

// Steps describe additions to the card. They never execute code or rewrite old rows.
export function validSteps(manifest: PluginManifest, bytes: Buffer | undefined) {
  if (!manifest.migrations) return true;
  if (!bytes) return false;
  try {
    const steps: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return (
      Array.isArray(steps) &&
      steps.length > 0 &&
      steps.length <= 128 &&
      steps.every((step) => {
        if (
          !step ||
          typeof step !== "object" ||
          !manifest.data.adds.recordTypes.includes(step.resource)
        )
          return false;
        if (step.op === "addType") return Object.keys(step).length === 2;
        return (
          step.op === "addField" &&
          Object.keys(step).length === 3 &&
          manifest.data.grants.some(
            (g) => g.resource === step.resource && "fields" in g && g.fields.includes(step.field),
          )
        );
      })
    );
  } catch {
    return false;
  }
}
