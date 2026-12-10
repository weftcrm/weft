// SPDX-License-Identifier: MIT

/**
 * Checks a plugin manifest (format 2) and returns a plain copy.
 * Fail closed: an unknown property, a wildcard field, a second grant for the
 * same operation, or a plugin id where a capability name belongs refuses the
 * whole card. A parent field does not imply its children: `address` and
 * `address.city` stay two paths, and only the paths that are written are kept.
 */
import { parseActionRef } from "./action-ref.ts";
import {
  EFFECTS,
  type EffectName,
  type HttpMethod,
  includes,
  isCapabilityName,
  isConnectorUrl,
  isDottedName,
  isFieldPath,
  isPluginId,
  isProvidedVersion,
  isRelativeFile,
  isSchedule,
  isTimeZone,
  isVersionRange,
  MANIFEST_OPS,
  MAX_CONNECTOR_PATHS,
  type ManifestOp,
  METHODS,
  PUBLISHER,
  RISKS,
  type Risk,
  SEMVER,
  SIMPLE_ID,
} from "./names.ts";
import { allowOnly, isPlainObject, own, type Props, readArray } from "./plain.ts";
import { MANIFEST_FORMAT_VERSION } from "./schema.ts";
import { type SummaryLang, summarize } from "./summary.ts";

const MAX_LIST = 64;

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
  | { readonly ok: false; readonly errors: readonly string[] };

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) freeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

function readText(props: Props, key: string, path: string, errors: string[]): string {
  const value = own(props, key);
  if (typeof value !== "string" || value === "" || value.length > 300) {
    errors.push(`${path}.${key}: must be a non-empty text`);
    return "";
  }
  return value;
}

function readBool(props: Props, key: string, path: string, errors: string[]): boolean | undefined {
  const value = own(props, key);
  if (typeof value !== "boolean") {
    errors.push(`${path}.${key}: must be true or false`);
    return undefined;
  }
  return value;
}

function bounded(entries: readonly unknown[] | undefined, path: string, errors: string[]): boolean {
  if (entries !== undefined && entries.length > MAX_LIST) {
    errors.push(`${path}: must list at most ${MAX_LIST} entries`);
    return false;
  }
  return true;
}

function unique(values: readonly string[], path: string, errors: string[], label: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) errors.push(`${path}: ${label} "${value}" is repeated`);
    seen.add(value);
  }
}

function readNameMap(
  props: Props,
  key: string,
  path: string,
  errors: string[],
  acceptValue: (value: string) => boolean,
  valueProblem: string,
): Record<string, string> | undefined {
  const raw = own(props, key);
  if (!isPlainObject(raw)) {
    errors.push(`${path}.${key}: must be an object`);
    return undefined;
  }
  const result: Record<string, string> = Object.create(null);
  let count = 0;
  for (const property of Reflect.ownKeys(raw)) {
    const name = String(property);
    const itemPath = `${path}.${key}["${name}"]`;
    if (typeof property !== "string" || property === "__proto__" || property === "constructor") {
      errors.push(`${itemPath}: unknown property`);
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(raw, property);
    if (descriptor === undefined || !("value" in descriptor)) {
      errors.push(`${itemPath}: must be a plain value, not an accessor`);
      continue;
    }
    count++;
    if (!isCapabilityName(property)) {
      const why = isPluginId(property)
        ? `name a capability such as "sales.quotes", not the plugin id "${property}"`
        : `must be a capability name such as "sales.quotes", not "${property}"`;
      errors.push(`${itemPath}: ${why}`);
    }
    if (typeof descriptor.value !== "string" || !acceptValue(descriptor.value)) {
      errors.push(`${itemPath}: ${valueProblem}`);
    } else if (isCapabilityName(property)) {
      result[property] = descriptor.value;
    }
  }
  if (count > MAX_LIST) errors.push(`${path}.${key}: must list at most ${MAX_LIST} entries`);
  return result;
}

function readFields(props: Props, path: string, errors: string[]): string[] | undefined {
  const entries = readArray(props, "fields", "must be a list of fields", path, errors);
  if (entries === undefined) return undefined;
  if (!bounded(entries, `${path}.fields`, errors)) return undefined;
  if (entries.length === 0) {
    errors.push(`${path}.fields: name each field; an empty list is not "all fields"`);
    return undefined;
  }
  const fields: string[] = [];
  for (const [index, entry] of entries.entries()) {
    if (typeof entry !== "string" || !isFieldPath(entry)) {
      const star = entry === "*" || (typeof entry === "string" && entry.includes("*"));
      errors.push(
        `${path}.fields[${index}]: ${star ? '"*" is not a field; name each field' : "must name one field, with no *"}`,
      );
    } else {
      fields.push(entry);
    }
  }
  unique(fields, `${path}.fields`, errors, "field");
  return fields;
}

function readGrant(input: unknown, path: string, errors: string[]): ManifestGrant | undefined {
  if (!isPlainObject(input)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  const op = own(input, "op");
  const resource = own(input, "resource");
  const file = resource === "core.file";
  allowOnly(input, file ? ["resource", "op", "scope"] : ["resource", "op", "fields"], path, errors);
  if (typeof resource !== "string" || !isDottedName(resource)) {
    errors.push(`${path}.resource: must be a resource such as "core.contact"`);
  }
  if (!includes(MANIFEST_OPS, op)) {
    errors.push(
      `${path}.op: must be one of ${MANIFEST_OPS.join(", ")}; one grant covers one operation`,
    );
  }
  if (typeof resource !== "string" || !isDottedName(resource) || !includes(MANIFEST_OPS, op)) {
    return undefined;
  }
  if (resource === "core.file") {
    if (own(input, "scope") !== "own_plugin") {
      errors.push(`${path}.scope: file access must be "own_plugin"`);
      return undefined;
    }
    return { resource: "core.file", op, scope: "own_plugin" };
  }
  const fields = readFields(input, path, errors);
  if (fields === undefined) return undefined;
  return { resource, op, fields };
}

function readAction(input: unknown, path: string, errors: string[]): ManifestAction | undefined {
  if (!isPlainObject(input)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  allowOnly(input, ["id", "version", "risk", "effects", "calls"], path, errors);
  const id = readText(input, "id", path, errors);
  if (id !== "" && !isDottedName(id)) {
    errors.push(`${path}.id: must be a dotted name such as "sales.quote.draft"`);
  }
  const version = own(input, "version");
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > 2_147_483_647
  ) {
    errors.push(`${path}.version: must be a whole number from 1 to 2147483647`);
  }
  const risk = own(input, "risk");
  if (!includes(RISKS, risk)) errors.push(`${path}.risk: must be one of ${RISKS.join(", ")}`);
  const effectEntries =
    readArray(input, "effects", "must be a list of effects", path, errors) ?? [];
  const effects: EffectName[] = [];
  for (const [index, entry] of effectEntries.entries()) {
    if (!includes(EFFECTS, entry)) {
      const star = entry === "*" || (typeof entry === "string" && entry.includes("*"));
      errors.push(
        `${path}.effects[${index}]: ${star ? '"*" is not an effect; name each effect' : `must be one of ${EFFECTS.join(", ")}`}`,
      );
    } else {
      effects.push(entry);
    }
  }
  unique(effects, `${path}.effects`, errors, "effect");
  const callEntries =
    own(input, "calls") === undefined
      ? []
      : (readArray(input, "calls", "must be a list of core action references", path, errors) ?? []);
  const calls: string[] = [];
  for (const [index, entry] of callEntries.entries()) {
    const parsed = parseActionRef(entry);
    if (parsed === undefined) {
      errors.push(
        `${path}.calls[${index}]: must be a core action reference "<id>@<version>", such as "core.contact.read@1"`,
      );
    } else {
      calls.push(`${parsed.id}@${parsed.version}`);
    }
  }
  unique(calls, `${path}.calls`, errors, "action");
  if (typeof version !== "number" || !includes(RISKS, risk) || id === "") return undefined;
  return { id, version, risk, effects, calls };
}

function readEvent(input: unknown, path: string, errors: string[]): ManifestEvent | undefined {
  if (!isPlainObject(input)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  allowOnly(input, ["id", "version", "fields"], path, errors);
  const id = readText(input, "id", path, errors);
  if (id !== "" && !isDottedName(id)) errors.push(`${path}.id: must be a dotted name`);
  const version = own(input, "version");
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 1 ||
    version > 2_147_483_647
  ) {
    errors.push(`${path}.version: must be a whole number from 1 to 2147483647`);
  }
  const fields = readFields(input, path, errors);
  if (fields === undefined || typeof version !== "number" || id === "") return undefined;
  return { id, version, fields };
}

function readEvents(
  props: Props,
  path: string,
  errors: string[],
): { emits: ManifestEvent[]; subscribes: ManifestEvent[] } {
  const raw = own(props, "events");
  if (raw === undefined) return { emits: [], subscribes: [] };
  if (!isPlainObject(raw)) {
    errors.push(`${path}.events: must be an object`);
    return { emits: [], subscribes: [] };
  }
  allowOnly(raw, ["emits", "subscribes"], `${path}.events`, errors);
  const readList = (key: "emits" | "subscribes"): ManifestEvent[] => {
    if (own(raw, key) === undefined) return [];
    const entries = readArray(raw, key, "must be a list", `${path}.events`, errors) ?? [];
    bounded(entries, `${path}.events.${key}`, errors);
    const events: ManifestEvent[] = [];
    for (const [index, entry] of entries.entries()) {
      const event = readEvent(entry, `${path}.events.${key}[${index}]`, errors);
      if (event !== undefined) events.push(event);
    }
    unique(
      events.map((event) => `${event.id}@${event.version}`),
      `${path}.events.${key}`,
      errors,
      "event",
    );
    return events;
  };
  return { emits: readList("emits"), subscribes: readList("subscribes") };
}

function readAdds(props: Props, path: string, errors: string[]): PluginManifest["data"]["adds"] {
  const raw = own(props, "adds");
  if (raw === undefined) return { recordTypes: [], lineKinds: [] };
  if (!isPlainObject(raw)) {
    errors.push(`${path}.adds: must be an object`);
    return { recordTypes: [], lineKinds: [] };
  }
  allowOnly(raw, ["recordTypes", "lineKinds"], `${path}.adds`, errors);
  const recordTypes: string[] = [];
  if (own(raw, "recordTypes") !== undefined) {
    const entries = readArray(raw, "recordTypes", "must be a list", `${path}.adds`, errors) ?? [];
    bounded(entries, `${path}.adds.recordTypes`, errors);
    for (const [index, entry] of entries.entries()) {
      if (typeof entry !== "string" || !isDottedName(entry)) {
        errors.push(
          `${path}.adds.recordTypes[${index}]: must be a record type such as "sales.quote"`,
        );
      } else {
        recordTypes.push(entry);
      }
    }
    unique(recordTypes, `${path}.adds.recordTypes`, errors, "record type");
  }
  const lineKinds: LineKind[] = [];
  if (own(raw, "lineKinds") !== undefined) {
    const entries = readArray(raw, "lineKinds", "must be a list", `${path}.adds`, errors) ?? [];
    bounded(entries, `${path}.adds.lineKinds`, errors);
    for (const [index, entry] of entries.entries()) {
      const itemPath = `${path}.adds.lineKinds[${index}]`;
      if (!isPlainObject(entry)) {
        errors.push(`${itemPath}: must be an object`);
        continue;
      }
      allowOnly(entry, ["key", "schema", "printable"], itemPath, errors);
      const key = readText(entry, "key", itemPath, errors);
      const schema = readText(entry, "schema", itemPath, errors);
      if (key !== "" && !isDottedName(key)) errors.push(`${itemPath}.key: must be a dotted name`);
      if (schema !== "" && !isRelativeFile(schema)) {
        errors.push(
          `${itemPath}.schema: must be a file inside the plugin, such as "./schemas/line.json"`,
        );
      }
      const printable = own(entry, "printable");
      if (printable !== undefined && typeof printable !== "boolean") {
        errors.push(`${itemPath}.printable: must be true or false`);
      }
      if (key !== "" && schema !== "") {
        const kind: LineKind =
          typeof printable === "boolean" ? { key, schema, printable } : { key, schema };
        lineKinds.push(kind);
      }
    }
    unique(
      lineKinds.map((kind) => kind.key),
      `${path}.adds.lineKinds`,
      errors,
      "line kind",
    );
  }
  return { recordTypes, lineKinds };
}

function readUi(props: Props, path: string, errors: string[]): ManifestView[] {
  if (own(props, "ui") === undefined) return [];
  const entries = readArray(props, "ui", "must be a list", path, errors) ?? [];
  bounded(entries, `${path}.ui`, errors);
  const views: ManifestView[] = [];
  for (const [index, entry] of entries.entries()) {
    const itemPath = `${path}.ui[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${itemPath}: must be an object`);
      continue;
    }
    allowOnly(entry, ["slot", "kind", "view", "lineKind"], itemPath, errors);
    const slot = readText(entry, "slot", itemPath, errors);
    if (slot !== "" && !isDottedName(slot)) errors.push(`${itemPath}.slot: must be a dotted name`);
    const kind = own(entry, "kind");
    if (kind === "frame") {
      errors.push(
        `${itemPath}.kind: framed UI is not admitted; use "declarative" until that proof exists`,
      );
    } else if (kind !== "declarative") {
      errors.push(`${itemPath}.kind: must be "declarative"`);
    }
    const view = readText(entry, "view", itemPath, errors);
    if (view !== "" && !isRelativeFile(view)) {
      errors.push(
        `${itemPath}.view: must be a file inside the plugin, such as "./ui/detail.view.json"`,
      );
    }
    const lineKind = own(entry, "lineKind");
    if (lineKind !== undefined && (typeof lineKind !== "string" || !isDottedName(lineKind))) {
      errors.push(`${itemPath}.lineKind: must be a dotted name`);
    }
    if (slot !== "" && kind === "declarative" && view !== "") {
      views.push(
        typeof lineKind === "string" && isDottedName(lineKind)
          ? { slot, kind, view, lineKind }
          : { slot, kind, view },
      );
    }
  }
  return views;
}

function readConnectors(props: Props, path: string, errors: string[]): ManifestConnector[] {
  if (own(props, "connectors") === undefined) return [];
  const entries = readArray(props, "connectors", "must be a list", path, errors) ?? [];
  if (entries.length > 32) errors.push(`${path}.connectors: must list at most 32 entries`);
  const connectors: ManifestConnector[] = [];
  for (const [index, entry] of entries.entries()) {
    const itemPath = `${path}.connectors[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${itemPath}: must be an object`);
      continue;
    }
    allowOnly(
      entry,
      ["id", "baseUrl", "methods", "paths", "secretRef", "maxBodyKb"],
      itemPath,
      errors,
    );
    const id = readText(entry, "id", itemPath, errors);
    if (id !== "" && !SIMPLE_ID.test(id)) errors.push(`${itemPath}.id: must be a short name`);
    const baseUrl = readText(entry, "baseUrl", itemPath, errors);
    if (baseUrl !== "" && !isConnectorUrl(baseUrl)) {
      errors.push(
        `${itemPath}.baseUrl: must be "configured-at-install" or an https URL, with no *`,
      );
    }
    const secretRef = readText(entry, "secretRef", itemPath, errors);
    if (secretRef !== "" && !SIMPLE_ID.test(secretRef)) {
      errors.push(
        `${itemPath}.secretRef: must be the name of a secret the core holds, not the secret`,
      );
    }
    const maxBodyKb = own(entry, "maxBodyKb");
    if (
      typeof maxBodyKb !== "number" ||
      !Number.isInteger(maxBodyKb) ||
      maxBodyKb < 1 ||
      maxBodyKb > 1024
    ) {
      errors.push(`${itemPath}.maxBodyKb: must be a whole number of KiB from 1 to 1024`);
    }
    const methodEntries = readArray(entry, "methods", "must be a list", itemPath, errors) ?? [];
    const methods: HttpMethod[] = [];
    for (const [methodIndex, method] of methodEntries.entries()) {
      if (!includes(METHODS, method))
        errors.push(`${itemPath}.methods[${methodIndex}]: must be an HTTP method`);
      else methods.push(method);
    }
    unique(methods, `${itemPath}.methods`, errors, "method");
    const pathEntries = readArray(entry, "paths", "must be a list", itemPath, errors) ?? [];
    const paths: string[] = [];
    for (const [pathIndex, item] of pathEntries.entries()) {
      if (
        typeof item !== "string" ||
        !/^\/[a-zA-Z0-9._~/-]*$/.test(item) ||
        item.includes("..") ||
        item.includes("*")
      ) {
        errors.push(
          `${itemPath}.paths[${pathIndex}]: must be a path such as "/v1/model", with no *`,
        );
      } else {
        paths.push(item);
      }
    }
    if (methods.length === 0) errors.push(`${itemPath}.methods: name at least one method`);
    if (paths.length === 0) errors.push(`${itemPath}.paths: name at least one path`);
    if (pathEntries.length > MAX_CONNECTOR_PATHS) {
      errors.push(`${itemPath}.paths: must list at most ${MAX_CONNECTOR_PATHS} paths`);
    }
    if (
      id !== "" &&
      SIMPLE_ID.test(id) &&
      isConnectorUrl(baseUrl) &&
      SIMPLE_ID.test(secretRef) &&
      typeof maxBodyKb === "number" &&
      methods.length > 0 &&
      paths.length > 0
    ) {
      connectors.push({ id, baseUrl, methods, paths, secretRef, maxBodyKb });
    }
  }
  unique(
    connectors.map((connector) => connector.id),
    `${path}.connectors`,
    errors,
    "connector",
  );
  return connectors;
}

function readJobs(props: Props, path: string, errors: string[]): ManifestJob[] {
  if (own(props, "jobs") === undefined) return [];
  const entries = readArray(props, "jobs", "must be a list", path, errors) ?? [];
  if (entries.length > 32) errors.push(`${path}.jobs: must list at most 32 entries`);
  const jobs: ManifestJob[] = [];
  for (const [index, entry] of entries.entries()) {
    const itemPath = `${path}.jobs[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${itemPath}: must be an object`);
      continue;
    }
    allowOnly(entry, ["id", "schedule", "timezone", "misfire"], itemPath, errors);
    const id = readText(entry, "id", itemPath, errors);
    if (id !== "" && !SIMPLE_ID.test(id)) errors.push(`${itemPath}.id: must be a short name`);
    const schedule = readText(entry, "schedule", itemPath, errors);
    if (schedule !== "" && !isSchedule(schedule)) {
      errors.push(`${itemPath}.schedule: must be five fields, such as "0 16 * * *"`);
    }
    const timezone = readText(entry, "timezone", itemPath, errors);
    if (timezone !== "" && !isTimeZone(timezone)) {
      errors.push(`${itemPath}.timezone: must be "site" or a name such as "Europe/Rome"`);
    }
    if (own(entry, "misfire") !== "skip") {
      errors.push(`${itemPath}.misfire: must be "skip"`);
    }
    if (SIMPLE_ID.test(id) && isSchedule(schedule) && isTimeZone(timezone)) {
      jobs.push({ id, schedule, timezone, misfire: "skip" });
    }
  }
  unique(
    jobs.map((job) => job.id),
    `${path}.jobs`,
    errors,
    "job",
  );
  return jobs;
}

function readMigrations(
  props: Props,
  path: string,
  errors: string[],
): PluginManifest["migrations"] | undefined {
  const raw = own(props, "migrations");
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    errors.push(`${path}.migrations: must be an object`);
    return undefined;
  }
  allowOnly(raw, ["kind", "steps"], `${path}.migrations`, errors);
  if (own(raw, "kind") !== "declarative") {
    errors.push(`${path}.migrations.kind: must be "declarative"`);
  }
  const steps = readText(raw, "steps", `${path}.migrations`, errors);
  if (steps !== "" && !isRelativeFile(steps)) {
    errors.push(
      `${path}.migrations.steps: must be a folder inside the plugin, such as "./migrations/"`,
    );
  }
  if (own(raw, "kind") === "declarative" && isRelativeFile(steps))
    return { kind: "declarative", steps };
  return undefined;
}

/** Checks `input` and, when it is a manifest, explains it in Italian and English. */
export function checkManifest(input: unknown): CheckResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["manifest: must be an object"] };
  }
  allowOnly(
    input,
    [
      "format",
      "id",
      "version",
      "publisher",
      "engines",
      "requiresCapabilities",
      "providesCapabilities",
      "data",
      "actions",
      "events",
      "ui",
      "connectors",
      "jobs",
      "migrations",
    ],
    "manifest",
    errors,
  );
  if (own(input, "format") !== MANIFEST_FORMAT_VERSION) {
    errors.push("manifest.format: must be 2");
  }
  const id = readText(input, "id", "manifest", errors);
  if (id !== "" && !isPluginId(id)) {
    errors.push('manifest.id: must be a reverse-dns plugin id such as "com.weft.vendite"');
  }
  const version = readText(input, "version", "manifest", errors);
  if (version !== "" && !SEMVER.test(version)) {
    errors.push('manifest.version: must be major.minor.patch, such as "1.0.0"');
  }
  const publisher = readText(input, "publisher", "manifest", errors);
  if (publisher !== "" && !PUBLISHER.test(publisher)) {
    errors.push('manifest.publisher: must be a short name such as "weft"');
  }
  const enginesRaw = own(input, "engines");
  let weft = "";
  if (!isPlainObject(enginesRaw)) {
    errors.push("manifest.engines: must be an object");
  } else {
    allowOnly(enginesRaw, ["weft"], "manifest.engines", errors);
    weft = readText(enginesRaw, "weft", "manifest.engines", errors);
    if (weft !== "" && !isVersionRange(weft)) {
      errors.push(
        'manifest.engines.weft: must be a version range such as ">=1.2.0 <2.0.0", with no *',
      );
    }
  }
  const requiresCapabilities =
    readNameMap(
      input,
      "requiresCapabilities",
      "manifest",
      errors,
      isVersionRange,
      'must be a version range such as "^1", with no *',
    ) ?? {};
  if (id !== "" && Object.hasOwn(requiresCapabilities, id)) {
    errors.push(`manifest.requiresCapabilities["${id}"]: name a capability, not this plugin's id`);
  }
  const providesCapabilities =
    readNameMap(
      input,
      "providesCapabilities",
      "manifest",
      errors,
      isProvidedVersion,
      'must be a version such as "1" or "1.0", not a range and not *',
    ) ?? {};

  const dataRaw = own(input, "data");
  let data: PluginManifest["data"] = {
    adds: { recordTypes: [], lineKinds: [] },
    grants: [],
    export: false,
    search: [],
  };
  if (!isPlainObject(dataRaw)) {
    errors.push("manifest.data: must be an object");
  } else {
    allowOnly(dataRaw, ["adds", "grants", "export", "search"], "manifest.data", errors);
    const adds = readAdds(dataRaw, "manifest.data", errors);
    const grantEntries =
      readArray(dataRaw, "grants", "must be a list of grants", "manifest.data", errors) ?? [];
    bounded(grantEntries, "manifest.data.grants", errors);
    const grants: ManifestGrant[] = [];
    const seen = new Set<string>();
    for (const [index, entry] of grantEntries.entries()) {
      const grant = readGrant(entry, `manifest.data.grants[${index}]`, errors);
      if (grant === undefined) continue;
      const key = `${grant.resource}\0${grant.op}`;
      if (seen.has(key)) {
        errors.push(
          `manifest.data.grants[${index}]: "${grant.resource}" ${grant.op} is already declared; one grant per operation, with its own fields`,
        );
      }
      seen.add(key);
      grants.push(grant);
    }
    const exportData = readBool(dataRaw, "export", "manifest.data", errors);
    const searchEntries =
      readArray(dataRaw, "search", "must be a list of record types", "manifest.data", errors) ?? [];
    bounded(searchEntries, "manifest.data.search", errors);
    const search: string[] = [];
    for (const [index, entry] of searchEntries.entries()) {
      if (
        entry === "*" ||
        (typeof entry === "string" && entry.includes("*")) ||
        typeof entry !== "string" ||
        !isDottedName(entry)
      ) {
        errors.push(
          `manifest.data.search[${index}]: must name one record type, and "*" is not a record type`,
        );
      } else {
        search.push(entry);
      }
    }
    unique(search, "manifest.data.search", errors, "record type");
    data = { adds, grants, export: exportData === true, search };
  }

  const actionEntries =
    readArray(input, "actions", "must be a list of actions", "manifest", errors) ?? [];
  bounded(actionEntries, "manifest.actions", errors);
  const actions: ManifestAction[] = [];
  for (const [index, entry] of actionEntries.entries()) {
    const action = readAction(entry, `manifest.actions[${index}]`, errors);
    if (action !== undefined) actions.push(action);
  }
  unique(
    actions.map((action) => `${action.id}@${action.version}`),
    "manifest.actions",
    errors,
    "action",
  );

  const events = readEvents(input, "manifest", errors);
  const ui = readUi(input, "manifest", errors);
  const connectors = readConnectors(input, "manifest", errors);
  const jobs = readJobs(input, "manifest", errors);
  const migrations = readMigrations(input, "manifest", errors);

  if (errors.length > 0 || !isPluginId(id) || !SEMVER.test(version) || !isVersionRange(weft)) {
    return { ok: false, errors };
  }
  const manifest: PluginManifest = {
    format: 2,
    id,
    version,
    publisher,
    engines: { weft },
    requiresCapabilities,
    providesCapabilities,
    data,
    actions,
    events,
    ui,
    connectors,
    jobs,
    ...(migrations !== undefined ? { migrations } : {}),
  };
  return {
    ok: true,
    manifest: freeze(manifest),
    summary: { it: summarize(manifest, "it"), en: summarize(manifest, "en") },
  };
}
