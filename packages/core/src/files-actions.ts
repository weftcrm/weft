// SPDX-License-Identifier: AGPL-3.0-only
// The five file actions (slice S23). A download link that was revoked is not
// put back. The other four are inverses of each other: attaching and restoring
// are undone by removing, and removing is undone by restoring while the bytes
// and the retention window still match. The raw download token is never an
// input; only its hash is.
import type { ActionDef } from "./actions.ts";

export const FILE_ADDED = "core.contact.file_added";
export const FILE_REMOVED = "core.contact.file_removed";
export const FILE_RESTORED = "core.contact.file_restored";
export const FILE_CAPABILITY_CREATED = "core.contact.file_capability_created";
export const FILE_CAPABILITY_REVOKED = "core.contact.file_capability_revoked";

export const FILE_ADDED_REF = `${FILE_ADDED}@1`;
export const FILE_REMOVED_REF = `${FILE_REMOVED}@1`;
export const FILE_RESTORED_REF = `${FILE_RESTORED}@1`;
export const FILE_CAPABILITY_CREATED_REF = `${FILE_CAPABILITY_CREATED}@1`;
export const FILE_CAPABILITY_REVOKED_REF = `${FILE_CAPABILITY_REVOKED}@1`;

const FILE_GRANT = {
  system: [],
  grant: { resource: "contact", operation: "update" as const, fields: ["files"] },
};

interface FileRow {
  previous: string[] | null;
}

function sha256Bytes(value: unknown): Buffer {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    const error = new Error("file") as Error & { code: string };
    error.code = "22023";
    throw error;
  }
  return Buffer.from(value, "hex");
}

const FILE_ADDED_ACTION: ActionDef<{
  file: string;
  sha256: string;
  byteSize: number;
  mediaType: string;
  displayName: string;
}> = {
  id: FILE_ADDED,
  version: 1,
  target: "contact",
  allow: FILE_GRANT,
  undo: { kind: "inverse", action: FILE_REMOVED_REF },
  content: { keepDays: 365 },
  statements: {
    add: "select weft.contact_file_add($1, $2, $3, $4, $5, $6, $7) as previous",
  },
  async run(data, call) {
    const input = call.input;
    const result = await data.run<FileRow>("add", [
      call.callId,
      call.target.id,
      input.file,
      sha256Bytes(input.sha256),
      input.byteSize,
      input.mediaType,
      input.displayName,
    ]);
    const previous = result.rows[0]?.previous;
    return previous == null ? {} : { content: { previous } };
  },
};

const FILE_REMOVED_ACTION: ActionDef<{ file: string }> = {
  id: FILE_REMOVED,
  version: 1,
  target: "contact",
  allow: FILE_GRANT,
  undo: { kind: "inverse", action: FILE_RESTORED_REF },
  content: { keepDays: 365 },
  statements: {
    remove: "select weft.contact_file_remove($1, $2, $3) as previous",
  },
  async run(data, call) {
    const result = await data.run<FileRow>("remove", [
      call.callId,
      call.target.id,
      call.input.file,
    ]);
    const previous = result.rows[0]?.previous;
    return previous == null ? {} : { content: { previous } };
  },
};

const FILE_RESTORED_ACTION: ActionDef<{ file: string }> = {
  id: FILE_RESTORED,
  version: 1,
  target: "contact",
  allow: FILE_GRANT,
  undo: { kind: "inverse", action: FILE_REMOVED_REF },
  content: { keepDays: 365 },
  statements: {
    restore: "select weft.contact_file_restore($1, $2, $3) as previous",
  },
  async run(data, call) {
    const result = await data.run<FileRow>("restore", [
      call.callId,
      call.target.id,
      call.input.file,
    ]);
    const previous = result.rows[0]?.previous;
    return previous == null ? {} : { content: { previous } };
  },
};

const FILE_CAPABILITY_CREATED_ACTION: ActionDef<{
  file: string;
  capability: string;
  tokenHash: string;
}> = {
  id: FILE_CAPABILITY_CREATED,
  version: 1,
  target: "contact",
  allow: FILE_GRANT,
  undo: { kind: "inverse", action: FILE_CAPABILITY_REVOKED_REF },
  content: { keepDays: 365 },
  statements: {
    create: "select weft.contact_file_capability_create($1, $2, $3, $4, $5) as previous",
  },
  async run(data, call) {
    const input = call.input;
    const result = await data.run<FileRow>("create", [
      call.callId,
      call.target.id,
      input.file,
      input.capability,
      sha256Bytes(input.tokenHash),
    ]);
    const previous = result.rows[0]?.previous;
    return previous == null ? {} : { content: { previous } };
  },
};

const FILE_CAPABILITY_REVOKED_ACTION: ActionDef<{ file: string; capability: string }> = {
  id: FILE_CAPABILITY_REVOKED,
  version: 1,
  target: "contact",
  allow: FILE_GRANT,
  undo: { kind: "none", reason: "A revoked download link stays revoked." },
  content: { keepDays: 365 },
  statements: {
    revoke: "select weft.contact_file_capability_revoke($1, $2, $3, $4) as previous",
  },
  async run(data, call) {
    const result = await data.run<FileRow>("revoke", [
      call.callId,
      call.target.id,
      call.input.file,
      call.input.capability,
    ]);
    const previous = result.rows[0]?.previous;
    return previous == null ? {} : { content: { previous } };
  },
};

export const FILE_ACTIONS = [
  FILE_ADDED_ACTION,
  FILE_REMOVED_ACTION,
  FILE_RESTORED_ACTION,
  FILE_CAPABILITY_CREATED_ACTION,
  FILE_CAPABILITY_REVOKED_ACTION,
];
