// SPDX-License-Identifier: AGPL-3.0-only
import type { Readable, Writable } from "node:stream";
import { requireTargetBarrier } from "./gate.ts";
import { configuredLimits, type LaunchRequest } from "./launcher-protocol.ts";
import { relayStart } from "./launcher-transport.ts";

/** Pin the same evidence for the handshake and every start, even on a long-lived lease. */
export function launcherRuntime(
  store: string,
  brokerGroup: string,
  imageOrRelease: string,
  target: Awaited<ReturnType<typeof requireTargetBarrier>> | undefined,
) {
  const managedReport = target?.managedReport;
  const settings = {
    store,
    image: target?.image ?? imageOrRelease,
    limits: target?.limits,
    managedReport,
  };
  const authorizeStart = managedReport
    ? async () => (await requireTargetBarrier(imageOrRelease)).managedReport === managedReport
    : undefined;
  return {
    store,
    image: settings.image,
    brokerGroup,
    configuredLimits(request: Extract<LaunchRequest, { type: "open" | "check" }>) {
      return configuredLimits(request, settings);
    },
    relayStart(core: Readable, broker: Writable, open: () => boolean, refuse: () => void) {
      return relayStart(core, broker, open, refuse, authorizeStart);
    },
  };
}
