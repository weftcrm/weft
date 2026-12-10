// SPDX-License-Identifier: MIT

/**
 * Reads untrusted manifest JSON without calling accessors.
 * An accessor is refused and never invoked. An array with empty slots is
 * refused before its entries are visited, so a huge `length` costs nothing.
 */

export type Props = Record<PropertyKey, unknown>;

const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

export function isPlainObject(value: unknown): value is Props {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Own data value. A getter is not called: it has no `value`, so this returns undefined. */
export function own(props: Props, key: string): unknown {
  return Object.getOwnPropertyDescriptor(props, key)?.value;
}

export function allowOnly(
  props: Props,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Reflect.ownKeys(props)) {
    const name = String(key);
    if (typeof key !== "string" || !allowed.includes(key)) {
      errors.push(`${path}.${name}: unknown property`);
    } else if (!("value" in (Object.getOwnPropertyDescriptor(props, key) ?? {}))) {
      errors.push(`${path}.${name}: must be a plain value, not an accessor`);
    }
  }
}

/**
 * Entries of a plain array, read through property descriptors.
 * Returns undefined after reporting `expected` when the value is not a plain array.
 */
export function readArray(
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
