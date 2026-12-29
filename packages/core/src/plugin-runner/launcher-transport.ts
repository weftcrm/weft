// SPDX-License-Identifier: AGPL-3.0-only
import type { Readable, Writable } from "node:stream";
import { RunnerError } from "./errors.ts";

export const MAX_PACKET_BYTES = 64 * 1024;
const HEADER_BYTES = 5;
const LAUNCHER = 1;
const BROKER = 2;
const MAX_LAUNCHER_BYTES = 1024;

function packet(kind: number, body: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = kind;
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

export function launcherPacket(message: object): Buffer {
  return packet(LAUNCHER, Buffer.from(JSON.stringify(message)));
}

export function brokerPacket(bytes: Buffer): Buffer {
  if (bytes.length < 1 || bytes.length > MAX_PACKET_BYTES) throw new RunnerError("protocol");
  return packet(BROKER, bytes);
}

export async function* launcherPackets(source: AsyncIterable<Buffer>) {
  const header = Buffer.alloc(HEADER_BYTES);
  let headerUsed = 0;
  let body: Buffer | undefined;
  let bodyUsed = 0;
  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!body) {
        const copied = chunk.copy(header, headerUsed, offset, offset + HEADER_BYTES - headerUsed);
        offset += copied;
        headerUsed += copied;
        if (headerUsed !== HEADER_BYTES) continue;
        const length = header.readUInt32BE(1);
        const kind = header[0];
        if (
          (kind !== LAUNCHER && kind !== BROKER) ||
          length < 1 ||
          length > (kind === LAUNCHER ? MAX_LAUNCHER_BYTES : MAX_PACKET_BYTES)
        ) {
          throw new RunnerError("protocol");
        }
        body = Buffer.alloc(length);
        bodyUsed = 0;
      }
      const copied = chunk.copy(body, bodyUsed, offset, offset + body.length - bodyUsed);
      offset += copied;
      bodyUsed += copied;
      if (bodyUsed === body.length) {
        yield {
          source: header[0] === LAUNCHER ? ("launcher" as const) : ("broker" as const),
          body,
        };
        body = undefined;
        headerUsed = 0;
      }
    }
  }
  if (headerUsed !== 0) throw new RunnerError("protocol");
}

/**
 * Hands the core's bytes to the broker. The first line is the start frame, and the broker releases
 * the plugin only when it has all of it. So each piece of that line is handed over in the same step
 * that looks whether the launcher is open, and `refuse` runs instead when it is not: then the
 * plugin never starts. After that line the job is an ordinary one, and runs to its end.
 * Returns what stops the relay.
 */
export function relayStart(
  core: Readable,
  broker: Writable,
  open: () => boolean,
  refuse: () => void,
  authorize?: () => Promise<boolean>,
): () => void {
  let started = false;
  let stopped = false;
  let checking = false;
  const more = () => core.resume();
  const end = () => {
    if (!checking) broker.end();
  };
  const data = async (chunk: Buffer) => {
    // Hold the byte that completes the first line until the live managed report checks.
    const completes = !started && chunk.includes(10);
    let allowed = true;
    if (completes && authorize) {
      core.pause();
      checking = true;
      try {
        allowed = await authorize();
      } catch {
        allowed = false;
      }
      checking = false;
      if (stopped) return;
    }
    if (!started && (!allowed || !open())) {
      stop();
      refuse();
      return;
    }
    started ||= completes;
    if (!broker.write(chunk)) {
      core.pause();
      broker.once("drain", more);
    } else if (completes && authorize) core.resume();
    if (completes && authorize && core.readableEnded) broker.end();
  };
  function stop() {
    stopped = true;
    core.off("data", data);
    core.off("end", end);
    broker.off("drain", more);
  }
  core.on("data", data);
  core.once("end", end);
  core.resume();
  return stop;
}
