// SPDX-License-Identifier: MIT

/**
 * Checks a plugin manifest (format 2) and returns a plain copy.
 * Fail closed: an unknown property, a wildcard field, a second grant for the
 * same operation, or a plugin id where a capability name belongs refuses the
 * whole card. A parent field does not imply its children: `address` and
 * `address.city` stay two paths, and only the paths that are written are kept.
 */
import { formatManifestIssue, type ManifestIssue } from "./errors.ts";
import type { EffectName, HttpMethod, ManifestOp, Risk } from "./names.ts";
import { readManifestShape } from "./plain.ts";
import { freezeTree, MANIFEST_FORMAT_VERSION } from "./schema.ts";
import { renderCheckedSummary, type SummaryLang } from "./summary.ts";

export interface LineKind {
  readonly key: string;
  readonly schema: string;
  readonly printable?: boolean;
}

export interface FieldGrant {
  readonly resource: string;
  readonly op: ManifestOp;
  readonly fields: readonly string[];
}

export interface FileGrant {
  readonly resource: "core.file";
  readonly op: ManifestOp;
  readonly scope: "own_plugin";
}

export type ManifestGrant = FieldGrant | FileGrant;

export interface ManifestAction {
  readonly id: string;
  readonly version: number;
  readonly risk: Risk;
  readonly effects: readonly EffectName[];
  readonly calls: readonly string[];
}

export interface ManifestEvent {
  readonly id: string;
  readonly version: number;
  readonly fields: readonly string[];
}

export interface ManifestView {
  readonly slot: string;
  readonly kind: "declarative";
  readonly view: string;
  readonly lineKind?: string;
}

export interface ManifestConnector {
  readonly id: string;
  readonly baseUrl: string;
  readonly methods: readonly HttpMethod[];
  readonly paths: readonly string[];
  readonly secretRef: string;
  readonly maxBodyKb: number;
}

export interface ManifestJob {
  readonly id: string;
  readonly schedule: string;
  readonly timezone: string;
  readonly misfire: "skip";
}

export interface PluginManifest {
  readonly format: 2;
  readonly id: string;
  readonly version: string;
  readonly publisher: string;
  readonly engines: { readonly weft: string };
  readonly requiresCapabilities: Readonly<Record<string, string>>;
  readonly providesCapabilities: Readonly<Record<string, string>>;
  readonly data: {
    readonly adds: {
      readonly recordTypes: readonly string[];
      readonly lineKinds: readonly LineKind[];
    };
    readonly grants: readonly ManifestGrant[];
    readonly export: boolean;
    readonly search: readonly string[];
  };
  readonly actions: readonly ManifestAction[];
  readonly events: {
    readonly emits: readonly ManifestEvent[];
    readonly subscribes: readonly ManifestEvent[];
  };
  readonly ui: readonly ManifestView[];
  readonly connectors: readonly ManifestConnector[];
  readonly jobs: readonly ManifestJob[];
  readonly migrations?: { readonly kind: "declarative"; readonly steps: string };
}

export type CheckResult =
  | {
      readonly ok: true;
      readonly manifest: PluginManifest;
      readonly summary: Record<SummaryLang, string>;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
      readonly issues: readonly ManifestIssue[];
    };

export function refused(issue: ManifestIssue): CheckResult {
  return { ok: false, errors: [formatManifestIssue(issue, "en")], issues: [issue] };
}

function repeated<T>(
  entries: readonly T[],
  identity: (entry: T) => string,
  path: string,
  code: "duplicate" | "duplicate_grant" = "duplicate",
): ManifestIssue | undefined {
  const identities = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const key = identity(entry);
    if (identities.has(key)) return { code, path: `${path}[${index}]` };
    identities.add(key);
  }
  return undefined;
}

type WireManifest = Omit<
  PluginManifest,
  "data" | "actions" | "events" | "ui" | "connectors" | "jobs"
> & {
  readonly data: Omit<PluginManifest["data"], "adds"> & {
    readonly adds?: Partial<PluginManifest["data"]["adds"]>;
  };
  readonly actions: readonly (Omit<ManifestAction, "calls"> & {
    readonly calls?: readonly string[];
  })[];
  readonly events?: Partial<PluginManifest["events"]>;
  readonly ui?: PluginManifest["ui"];
  readonly connectors?: PluginManifest["connectors"];
  readonly jobs?: PluginManifest["jobs"];
};

/** Checks `input` and, when it is a manifest, explains it in Italian and English. */
export function checkManifest(input: unknown): CheckResult {
  const shape = readManifestShape(input);
  if ("code" in shape) return refused(shape);

  // The schema walk has copied the data. Normalize optional sections for SDK and core callers.
  const raw = shape.value as unknown as WireManifest;
  const manifest: PluginManifest = {
    ...raw,
    format: MANIFEST_FORMAT_VERSION,
    data: {
      ...raw.data,
      adds: {
        recordTypes: raw.data.adds?.recordTypes ?? [],
        lineKinds: raw.data.adds?.lineKinds ?? [],
      },
    },
    actions: raw.actions.map((action) => ({ ...action, calls: action.calls ?? [] })),
    events: { emits: raw.events?.emits ?? [], subscribes: raw.events?.subscribes ?? [] },
    ui: raw.ui ?? [],
    connectors: raw.connectors ?? [],
    jobs: raw.jobs ?? [],
  };

  const versioned = (entry: { id: string; version: number }) => `${entry.id}@${entry.version}`;
  const duplicate =
    repeated(
      manifest.data.grants,
      (grant) => `${grant.resource}/${grant.op}`,
      "manifest.data.grants",
      "duplicate_grant",
    ) ??
    repeated(manifest.data.adds.lineKinds, (kind) => kind.key, "manifest.data.adds.lineKinds") ??
    repeated(manifest.actions, versioned, "manifest.actions") ??
    repeated(manifest.events.emits, versioned, "manifest.events.emits") ??
    repeated(manifest.events.subscribes, versioned, "manifest.events.subscribes") ??
    repeated(manifest.ui, (view) => `${view.slot}/${view.lineKind ?? ""}`, "manifest.ui") ??
    repeated(manifest.connectors, (connector) => connector.id, "manifest.connectors") ??
    repeated(manifest.jobs, (job) => job.id, "manifest.jobs");
  if (duplicate) return refused(duplicate);
  freezeTree(manifest);
  return { ok: true, manifest, summary: renderCheckedSummary(manifest) };
}
