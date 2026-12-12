// SPDX-License-Identifier: AGPL-3.0-only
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
