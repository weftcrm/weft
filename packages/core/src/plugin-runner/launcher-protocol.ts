// SPDX-License-Identifier: AGPL-3.0-only
import { RunnerError } from "./errors.ts";
import { DIGEST, type Limits, limitsFor } from "./linux.ts";

export const LAUNCHER_SOCKET = "/run/weft-plugin-launcher.sock";
export const MCP_LAUNCHER_SOCKET = "/var/lib/weft-plugin-launcher/channel/launcher.sock";
export const MCP_ARTEFACT_STORE = "/var/lib/weft-plugin-launcher/artefacts";
export const MAX_LAUNCH_REQUEST = 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Settings = { image: string; store: string; limits: Limits };

export type LaunchRequest =
  | ({ type: "open" } & Settings)
  | ({ type: "check" } & Settings)
  | { type: "run"; lease: string; installation: string; digest: string };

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
      Object.keys(value).length === 4 &&
      typeof value.image === "string" &&
      /^sha256:[0-9a-f]{64}$/.test(value.image) &&
      typeof value.store === "string" &&
      value.limits &&
      typeof value.limits === "object" &&
      !Array.isArray(value.limits)
    ) {
      return {
        type: value.type,
        image: value.image,
        store: value.store,
        limits: limitsFor(value.limits),
      };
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
  },
): Limits {
  if (
    request.image !== configured.image ||
    request.store !== configured.store ||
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
