// SPDX-License-Identifier: AGPL-3.0-only
import { TextDecoder } from "node:util";
import { checkedRequest, MAX_RPC_BYTES, type RpcRequest } from "@weft/plugin-sdk";

export const MAX_REQUESTS = 16;
export const CALL_TIMEOUT_MS = 1_000;
export const WORK_TIMEOUT_MS = 12_000;
export const MAX_CONCURRENT_PLUGINS = 4;
export const TOKEN = /^[0-9a-f]{64}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class RunnerError extends Error {
  constructor(readonlyCode: string) {
    super(readonlyCode);
    this.code = readonlyCode;
  }
  readonly code: string;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

/** Newline framing, with one fixed-size buffer and no unbounded readline queue. */
export async function* frames(source: AsyncIterable<Buffer>): AsyncGenerator<unknown> {
  const buffer = Buffer.alloc(MAX_RPC_BYTES);
  let length = 0;
  for await (const chunk of source) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (end - start > buffer.length - length) throw new RunnerError("size");
      length += chunk.copy(buffer, length, start, end);
      start = end + 1;
      if (newline === -1) continue;
      let value: unknown;
      try {
        value = JSON.parse(decoder.decode(buffer.subarray(0, length)));
      } catch {
        throw new RunnerError("protocol");
      }
      length = 0;
      yield value;
    }
  }
  if (length !== 0) throw new RunnerError("protocol");
}

export function encode(value: unknown): string {
  const line = JSON.stringify(value);
  if (line === undefined) throw new RunnerError("protocol");
  if (Buffer.byteLength(line) > MAX_RPC_BYTES) throw new RunnerError("size");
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
