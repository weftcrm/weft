// SPDX-License-Identifier: MIT
import {
  BLOCK_COMPONENTS,
  type Block,
  type ButtonBlock,
  type ChoiceOption,
  type FieldBlock,
  isPluginActionRef,
  type ListBlock,
  type ListItem,
  MODEL_FORMATS,
  type ModelBlock,
  type ModelFormat,
  type PluginActionRef,
} from "./blocks.ts";

/**
 * A translation key: segments of letters and digits separated by dots, the
 * first starting with a lower-case letter (`contacts.empty`).
 */
const TRANSLATION_KEY = /^[a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9]+)*$/;

/** A form name: a lower-case letter, then lower-case letters, digits or `_`. */
const FIELD_NAME = /^[a-z][a-z0-9_]*$/;

/** Canonical lowercase UUID for an optional private asset reference. */
const ASSET_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ParseResult =
  | { readonly ok: true; readonly block: Block }
  | { readonly ok: false; readonly errors: readonly string[] };

type Props = Record<PropertyKey, unknown>;

/**
 * Checks that `input` is exactly one building block and returns a copy of it.
 *
 * The check is fail-closed: an unknown component, an unknown property, an
 * accessor instead of a plain value (on an object or an array entry; it is
 * never called), an array with empty slots or extra properties, or a value of
 * the wrong type refuses the whole block, so nothing extra (a style, a script,
 * an event handler) reaches the core. Every problem found is listed, each with the path to the value.
 */
export function parseBlock(input: unknown): ParseResult {
  const errors: string[] = [];
  const block = readBlock(input, "block", errors);
  if (block === undefined || errors.length > 0) return { ok: false, errors };
  return { ok: true, block };
}

function readBlock(input: unknown, path: string, errors: string[]): Block | undefined {
  if (!isPlainObject(input)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  const component = own(input, "component");
  if (component === "button") return readButton(input, path, errors);
  if (component === "list") return readList(input, path, errors);
  if (component === "field") return readField(input, path, errors);
  if (component === "model") return readModel(input, path, errors);
  errors.push(`${path}.component: must be one of ${BLOCK_COMPONENTS.join(", ")}`);
  return undefined;
}

function readModel(props: Props, path: string, errors: string[]): ModelBlock {
  allowOnly(
    props,
    ["component", "label", "description", "empty", "format", "assetId"],
    path,
    errors,
  );
  const label = readKey(props, "label", path, errors);
  const description = readKey(props, "description", path, errors);
  const empty = readKey(props, "empty", path, errors);
  const rawFormat = own(props, "format");
  let format: ModelFormat = "glb";
  if (typeof rawFormat === "string" && (MODEL_FORMATS as readonly string[]).includes(rawFormat)) {
    format = rawFormat as ModelFormat;
  } else {
    errors.push(`${path}.format: must be one of ${MODEL_FORMATS.join(", ")}`);
  }
  const rawAssetId = own(props, "assetId");
  let assetId: string | undefined;
  if (rawAssetId !== undefined) {
    if (typeof rawAssetId === "string" && ASSET_UUID.test(rawAssetId)) {
      assetId = rawAssetId;
    } else {
      errors.push(`${path}.assetId: must be a lowercase UUID`);
    }
  }
  return {
    component: "model",
    label,
    description,
    empty,
    format,
    ...(assetId !== undefined ? { assetId } : {}),
  };
}

function readButton(props: Props, path: string, errors: string[]): ButtonBlock {
  allowOnly(props, ["component", "label", "variant", "submit", "action"], path, errors);
  const label = readKey(props, "label", path, errors);
  const variant = own(props, "variant");
  if (variant !== undefined && variant !== "primary" && variant !== "secondary") {
    errors.push(`${path}.variant: must be "primary" or "secondary"`);
  }
  const submit = readOptional(props, "submit", "boolean", path, errors);
  const action = readOptionalAction(props, path, errors);
  return {
    component: "button",
    label,
    ...(variant === "primary" || variant === "secondary" ? { variant } : {}),
    ...(submit !== undefined ? { submit } : {}),
    ...(action !== undefined ? { action } : {}),
  };
}

function readOptionalAction(
  props: Props,
  path: string,
  errors: string[],
): PluginActionRef | undefined {
  const value = own(props, "action");
  if (value === undefined) return undefined;
  if (!isPluginActionRef(value)) {
    errors.push(`${path}.action: must be a plugin action reference such as "plugin.record.save@1"`);
    return undefined;
  }
  return value;
}

function readList(props: Props, path: string, errors: string[]): ListBlock {
  allowOnly(props, ["component", "label", "items", "empty"], path, errors);
  const label = readKey(props, "label", path, errors);
  const empty = readKey(props, "empty", path, errors);
  const entries = readArray(props, "items", "must be a list", path, errors) ?? [];
  const items: ListItem[] = [];
  const ids = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const itemPath = `${path}.items[${index}]`;
    const item = readItem(entry, itemPath, errors);
    if (item === undefined) continue;
    if (ids.has(item.id)) errors.push(`${itemPath}.id: repeats an earlier item's id`);
    ids.add(item.id);
    items.push(item);
  }
  return { component: "list", label, items, empty };
}

function readItem(input: unknown, path: string, errors: string[]): ListItem | undefined {
  if (!isPlainObject(input)) {
    errors.push(`${path}: must be an object`);
    return undefined;
  }
  allowOnly(input, ["id", "title", "detail"], path, errors);
  const id = readText(input, "id", path, errors);
  const title = readText(input, "title", path, errors);
  const detail = readOptional(input, "detail", "string", path, errors);
  return { id, title, ...(detail !== undefined ? { detail } : {}) };
}

function readField(props: Props, path: string, errors: string[]): FieldBlock | undefined {
  const base = ["component", "input", "name", "label", "hint", "required"];
  const input = own(props, "input");
  if (input !== "text" && input !== "choice") {
    errors.push(`${path}.input: must be "text" or "choice"`);
    return undefined;
  }
  allowOnly(
    props,
    [...base, ...(input === "text" ? ["value"] : ["options", "value"])],
    path,
    errors,
  );
  const name = readText(props, "name", path, errors);
  if (name !== "" && !FIELD_NAME.test(name)) {
    errors.push(
      `${path}.name: must be a lower-case letter followed by lower-case letters, digits or _`,
    );
  }
  const label = readKey(props, "label", path, errors);
  const hint = own(props, "hint") === undefined ? undefined : readKey(props, "hint", path, errors);
  const required = readOptional(props, "required", "boolean", path, errors);
  const value = readOptional(props, "value", "string", path, errors);
  const common = {
    component: "field" as const,
    name,
    label,
    ...(hint !== undefined ? { hint } : {}),
    ...(required !== undefined ? { required } : {}),
    ...(value !== undefined ? { value } : {}),
  };
  if (input === "text") return { ...common, input };

  const options = readOptions(props, path, errors);
  if (value !== undefined && !options.some((option) => option.value === value)) {
    errors.push(`${path}.value: must be the value of one of the options`);
  }
  return { ...common, input, options };
}

function readOptions(props: Props, path: string, errors: string[]): ChoiceOption[] {
  const expected = "must be a list with at least one option";
  const entries = readArray(props, "options", expected, path, errors);
  if (entries?.length === 0) errors.push(`${path}.options: ${expected}`);
  const options: ChoiceOption[] = [];
  const values = new Set<string>();
  for (const [index, option] of (entries ?? []).entries()) {
    const optionPath = `${path}.options[${index}]`;
    if (!isPlainObject(option)) {
      errors.push(`${optionPath}: must be an object`);
      continue;
    }
    allowOnly(option, ["value", "label"], optionPath, errors);
    const value = readText(option, "value", optionPath, errors);
    const label = readKey(option, "label", optionPath, errors);
    if (values.has(value)) errors.push(`${optionPath}.value: repeats an earlier option's value`);
    values.add(value);
    options.push({ value, label });
  }
  return options;
}

/** A plain object: not an array, not a class instance. */
function isPlainObject(value: unknown): value is Props {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * An own data property's value: never one inherited from the prototype, and
 * never the result of calling a getter (an accessor reads as undefined).
 */
function own(props: Props, key: string): unknown {
  return Object.getOwnPropertyDescriptor(props, key)?.value;
}

/** A canonical array index: `0`, or digits without a leading zero. */
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

/**
 * The entries of a plain array held in an own data property, read through
 * their property descriptors like every other value: an accessor entry is
 * refused without being called, and so is any own property besides `length`
 * and the indices (a named property, a symbol). An array with empty slots is
 * refused before its entries are visited, so a huge `length` costs nothing.
 * Returns undefined, after reporting `expected`, when the value is not a
 * plain array.
 *
 * Proxies are out of scope: JavaScript cannot tell one apart, and data that
 * arrives as JSON or through structured cloning never holds one.
 */
function readArray(
  props: Props,
  key: string,
  expected: string,
  path: string,
  errors: string[],
): unknown[] | undefined {
  const raw = own(props, key);
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) {
    errors.push(`${path}.${key}: ${expected}`);
    return undefined;
  }
  const length = raw.length;
  let indices = 0;
  for (const name of Reflect.ownKeys(raw)) {
    if (name === "length") continue;
    if (typeof name === "string" && ARRAY_INDEX.test(name) && Number(name) < length) {
      indices++;
    } else {
      errors.push(`${path}.${key}.${String(name)}: unknown property`);
    }
  }
  if (indices !== length) {
    errors.push(`${path}.${key}: must not have empty slots`);
    return undefined;
  }
  const entries: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, index);
    if (descriptor !== undefined && !("value" in descriptor)) {
      errors.push(`${path}.${key}[${index}]: must be a plain value, not an accessor`);
    }
    entries.push(descriptor?.value);
  }
  return entries;
}

/** Refuses every property not in `allowed`, and accessors (getters, setters) everywhere. */
function allowOnly(props: Props, allowed: readonly string[], path: string, errors: string[]) {
  for (const key of Reflect.ownKeys(props)) {
    const name = String(key);
    if (typeof key !== "string" || !allowed.includes(key)) {
      errors.push(`${path}.${name}: unknown property`);
    } else if (!("value" in (Object.getOwnPropertyDescriptor(props, key) ?? {}))) {
      errors.push(`${path}.${name}: must be a plain value, not an accessor`);
    }
  }
}

function readText(props: Props, key: string, path: string, errors: string[]): string {
  const value = own(props, key);
  if (typeof value !== "string" || value === "") {
    errors.push(`${path}.${key}: must be a non-empty text`);
    return "";
  }
  return value;
}

function readKey(props: Props, key: string, path: string, errors: string[]): string {
  const value = own(props, key);
  if (typeof value !== "string" || !TRANSLATION_KEY.test(value)) {
    errors.push(`${path}.${key}: must be a translation key such as "contacts.empty"`);
    return "";
  }
  return value;
}

function readOptional<T extends "string" | "boolean">(
  props: Props,
  key: string,
  type: T,
  path: string,
  errors: string[],
): (T extends "string" ? string : boolean) | undefined {
  const value = own(props, key);
  if (value === undefined) return undefined;
  if (typeof value !== type) {
    errors.push(`${path}.${key}: must be a ${type === "string" ? "text" : "boolean"}`);
    return undefined;
  }
  return value as T extends "string" ? string : boolean;
}
