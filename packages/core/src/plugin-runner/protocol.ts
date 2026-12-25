// SPDX-License-Identifier: AGPL-3.0-only
import { TextDecoder } from "node:util";
import { checkedRequest, MAX_RPC_BYTES, type RpcRequest } from "@weft/plugin-sdk";
import { RunnerError } from "./errors.ts";

export { RunnerError } from "./errors.ts";

export const MAX_REQUESTS = 16;
export { CALL_TIMEOUT_MS, WORK_TIMEOUT_MS } from "./target-profile.ts";
export const MAX_CONCURRENT_PLUGINS = 4;
export const TOKEN = /^[0-9a-f]{64}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const decoder = new TextDecoder("utf-8", { fatal: true });

/** Newline framing, with one fixed-size buffer and no unbounded readline queue. */
export class JsonFrames {
  readonly #buffer: Buffer;
  constructor(limit: number = MAX_RPC_BYTES) {
    this.#buffer = Buffer.alloc(limit);
  }
  #length = 0;

  *push(chunk: Buffer): Generator<unknown> {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (end - start > this.#buffer.length - this.#length) throw new RunnerError("size");
      this.#length += chunk.copy(this.#buffer, this.#length, start, end);
      start = end + 1;
      if (newline === -1) continue;
      let value: unknown;
      try {
        value = JSON.parse(decoder.decode(this.#buffer.subarray(0, this.#length)));
      } catch {
        throw new RunnerError("protocol");
      }
      this.#length = 0;
      yield value;
    }
  }

  finish() {
    if (this.#length !== 0) throw new RunnerError("protocol");
  }
}

// Only trusted host input carries two 2 MiB record sets plus bounded metadata.
export const HOST_FRAME_BYTES = 5 * 1024 * 1024;
/** The answer that carries a personal document, with room for the envelope around it. */
export const DOCUMENT_FRAME_BYTES = 256 * 1024 + 1024;
export async function* frames(
  source: AsyncIterable<Buffer>,
  limit: number = MAX_RPC_BYTES,
): AsyncGenerator<unknown> {
  const parser = new JsonFrames(limit);
  for await (const chunk of source) yield* parser.push(chunk);
  parser.finish();
}

export function encode(value: unknown, limit: number = MAX_RPC_BYTES): string {
  const line = JSON.stringify(value);
  if (line === undefined) throw new RunnerError("protocol");
  if (Buffer.byteLength(line) > limit) throw new RunnerError("size");
  return `${line}\n`;
}

export function request(value: unknown, token: string): RpcRequest {
  let checked: RpcRequest;
  try {
    checked = checkedRequest(value);
  } catch {
    throw new RunnerError("protocol");
  }
  if (checked.token !== token) throw new RunnerError("context_denied");
  return checked;
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RunnerError("protocol");
  }
  return value as Record<string, unknown>;
}
