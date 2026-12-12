// SPDX-License-Identifier: MIT

/**
 * A reference to an action, `<id>@<version>`, in the form the core has used
 * since S03 (`core.system.installed@1`). The grammar is copied here so this
 * MIT package does not import the core. `id` is `DOTTED_NAME`; `version` is a
 * whole number from 1 to `MAX_ACTION_VERSION` with no leading zero.
 */
import {
  ACTION_VERSION_PATTERN,
  DOTTED_NAME,
  MAX_ACTION_VERSION,
  MAX_NAME_LENGTH,
} from "./names.ts";

const REF = new RegExp(`^(?=.{1,${MAX_NAME_LENGTH}}@)([^@]+)@(${ACTION_VERSION_PATTERN})$`);

export interface ActionRef {
  readonly id: string;
  readonly version: number;
}

export function parseActionRef(ref: unknown): ActionRef | undefined {
  if (typeof ref !== "string" || ref.length > MAX_NAME_LENGTH + 11) return undefined;
  const match = REF.exec(ref);
  const id = match?.[1];
  const versionText = match?.[2];
  if (id === undefined || versionText === undefined) return undefined;
  if (!DOTTED_NAME.test(id) || id.length > MAX_NAME_LENGTH) return undefined;
  const version = Number(versionText);
  if (!Number.isSafeInteger(version) || version < 1 || version > MAX_ACTION_VERSION) {
    return undefined;
  }
  return { id, version };
}

export function actionRef(id: string, version: number): string {
  return `${id}@${version}`;
}
