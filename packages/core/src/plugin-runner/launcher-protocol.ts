// SPDX-License-Identifier: AGPL-3.0-only
import { RunnerError } from "./errors.ts";
import type { QueueTicket } from "./launcher-queue.ts";
import { DIGEST, type Limits, limitsFor } from "./linux.ts";

export const LAUNCHER_SOCKET = "/run/weft-plugin-launcher.sock";
export const MCP_LAUNCHER_SOCKET = "/var/lib/weft-plugin-launcher/channel/launcher.sock";
export const MCP_ARTEFACT_STORE = "/var/lib/weft-plugin-launcher/artefacts";
export const MAX_LAUNCH_REQUEST = 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Settings = { image: string; store: string; limits: Limits; managedReport?: string };

export type LaunchRequest =
  // A core without a ticket waits as a background job.
  | ({ type: "open"; queue?: QueueTicket } & Settings)
  | ({ type: "check" } & Settings)
  | { type: "run"; lease: string; installation: string; digest: string };

function ticket(value: unknown): QueueTicket {
  const { kind, caller, plugin, waitMs, ...rest } = value as Record<string, unknown>;
  const label = (entry: unknown): entry is string | undefined =>
    entry === undefined || (typeof entry === "string" && DIGEST.test(entry));
  if (
    (kind !== "person" && kind !== "background") ||
    !label(caller) ||
    !label(plugin) ||
    // Without a label the limit of one person could not hold.
    (kind === "person" && caller === undefined) ||
    (waitMs !== undefined &&
      !(Number.isSafeInteger(waitMs) && Number(waitMs) >= 1 && Number(waitMs) <= 60_000)) ||
    Object.keys(rest).length
  )
    throw new Error();
  return {
    kind,
    ...(caller && { caller }),
    ...(plugin && { plugin }),
    ...(waitMs !== undefined && { waitMs: Number(waitMs) }),
  };
}

export function launchRequest(frame: Buffer): LaunchRequest {
  try {
    const newline = frame.indexOf(10);
    if (newline < 0 || newline > MAX_LAUNCH_REQUEST || newline !== frame.length - 1)
      throw new Error();
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(0, newline)),
    );
    if (
      (value?.type === "open" || value?.type === "check") &&
      Object.keys(value).length ===
        4 +
          Number(value.type === "open" && value.queue !== undefined) +
          Number(value.managedReport !== undefined) &&
      (value.managedReport === undefined ||
        (typeof value.managedReport === "string" && DIGEST.test(value.managedReport))) &&
      typeof value.image === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(value.image) &&
      typeof value.store === "string" &&
      value.limits &&
      typeof value.limits === "object" &&
      !Array.isArray(value.limits)
    ) {
      const settings = {
        image: value.image,
        store: value.store,
        ...(value.managedReport && { managedReport: value.managedReport }),
        limits: limitsFor(value.limits),
      };
      return value.type === "open" && value.queue !== undefined
        ? { type: "open", ...settings, queue: ticket(value.queue) }
        : { type: value.type, ...settings };
    }
    if (
      value?.type === "run" &&
      Object.keys(value).length === 4 &&
      typeof value.lease === "string" &&
      DIGEST.test(value.lease) &&
      typeof value.installation === "string" &&
      UUID.test(value.installation) &&
      typeof value.digest === "string" &&
      DIGEST.test(value.digest)
    ) {
      return {
        type: "run",
        lease: value.lease,
        installation: value.installation,
        digest: value.digest,
      };
    }
  } catch {
    // The launcher sends only a fixed refusal to the control client.
  }
  throw new RunnerError("invalid_launch_request");
}

export function configuredLimits(
  request: Extract<LaunchRequest, { type: "open" | "check" }>,
  configured: {
    readonly image: string;
    readonly store: string;
    readonly limits?: Limits | undefined;
    readonly managedReport?: string | undefined;
  },
): Limits {
  if (
    request.image !== configured.image ||
    request.store !== configured.store ||
    request.managedReport !== configured.managedReport ||
    (configured.limits &&
      Object.entries(configured.limits).some(
        ([key, value]) => request.limits[key as keyof Limits] !== value,
      ))
  ) {
    throw new RunnerError("barrier_unavailable");
  }
  return request.limits;
}

export function requireLease<T extends { readonly token: string }>(
  request: Extract<LaunchRequest, { type: "run" }>,
  active: T | undefined,
): T {
  if (!active || request.lease !== active.token) throw new RunnerError("invalid_launch_request");
  return active;
}
