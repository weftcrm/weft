// SPDX-License-Identifier: AGPL-3.0-only
// Shared checks for an uploaded file (slice S23). The route and the server
// actions both turn a refusal into one of the contact error keys. A client
// component must not import this file: it reaches @weft/core.
import {
  ActionDeniedError,
  ActionFailedError,
  DiskCapReachedError,
  FileInputError,
  type FileProblem,
  FileStoreError,
} from "@weft/core";
import type { ContactError } from "./contacts";
import { edgeRefusal, edgeSecret, throughEdge } from "./edge";
import { logEvent } from "./log";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A contact, file or capability id, or undefined when the value is not one. */
export function fileId(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

const FILE_PROBLEM: Record<FileProblem, ContactError> = {
  unavailable: "unavailable",
  too_big: "file_big",
  too_many: "file_count",
  type: "file_type",
  name: "file_name",
  empty: "file_empty",
  malformed: "failed",
  links: "file_links",
};

/**
 * The contact error key for a file refusal. A disk cap and a denial use the
 * keys the other contact forms already show. Anything else is thrown again.
 */
export function contactFileError(caught: unknown): ContactError {
  if (caught instanceof FileInputError) return FILE_PROBLEM[caught.problem];
  if (caught instanceof FileStoreError) return "failed";
  if (caught instanceof DiskCapReachedError) {
    return caught.status === "stale" ? "disk_stale" : "disk_full";
  }
  if (caught instanceof ActionDeniedError) {
    if (caught.reason === "disk") return "disk_full";
    if (caught.reason === "disk_stale") return "disk_stale";
    return "denied";
  }
  if (caught instanceof ActionFailedError) {
    logEvent("contacts.failed", caught);
    return "failed";
  }
  throw caught;
}

/** Reads a request body as chunks, without joining them into one buffer. */
export async function* streamOf(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Uint8Array, void, void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value !== undefined && value.byteLength > 0) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Streaming file routes bypass the body-cloning proxy, so they check the edge first. */
export function fileEdgeError(headers: Headers): Response | undefined {
  try {
    if (!throughEdge(headers, edgeSecret())) return edgeRefusal();
  } catch (error) {
    logEvent("proxy.edge-unconfigured", error);
    return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
  }
}

export function rejectFileMethod(request: Request): Response {
  return (
    fileEdgeError(request.headers) ??
    new Response(null, {
      status: 405,
      headers: { allow: "POST", "cache-control": "no-store" },
    })
  );
}

export function contentLengthOf(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}
