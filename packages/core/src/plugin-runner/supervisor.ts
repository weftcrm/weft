// SPDX-License-Identifier: AGPL-3.0-only
import { createConnection, type Socket } from "node:net";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RpcRequest, RpcResponse } from "@weft/plugin-sdk";
import { requireTargetBarrier } from "./gate.ts";
import { LAUNCHER_SOCKET, type LaunchRequest } from "./launcher-protocol.ts";
import type { QueueTicket } from "./launcher-queue.ts";
import { launcherPackets } from "./launcher-transport.ts";
import { DIGEST, engineering, type Limits, limitsFor } from "./linux.ts";
import {
  CALL_TIMEOUT_MS,
  DOCUMENT_FRAME_BYTES,
  encode,
  HOST_FRAME_BYTES,
  JsonFrames,
  MAX_CONCURRENT_PLUGINS,
  object,
  RunnerError,
  request,
  TOKEN,
  UUID,
  WORK_TIMEOUT_MS,
} from "./protocol.ts";
import { CONNECTOR_CALL_MS, LAUNCHER_TIMEOUT_MS, type TARGET_DEADLINES } from "./target-profile.ts";

export interface SupervisedWork {
  readonly installation: string;
  readonly digest: string;
  readonly token: string;
  readonly signal?: AbortSignal;
  result?(value: unknown): void;
  /** The result is a personal document, which may be larger than any other answer. */
  readonly document?: boolean;
  current(signal: AbortSignal): Promise<boolean>;
  start(emit: (input: unknown) => void, signal: AbortSignal): Promise<void>;
  call(call: RpcRequest, signal: AbortSignal): Promise<RpcResponse>;
}

export interface EngineeringRunnerConfig {
  readonly mode: "ci" | "development";
  readonly artefactStore: string;
  readonly image: string;
  readonly limits?: Partial<Limits>;
}

export function connectLauncher(request: LaunchRequest, path = LAUNCHER_SOCKET): Socket {
  const socket = createConnection({ path, allowHalfOpen: true });
  socket.on("error", () => undefined);
  socket.write(encode(request));
  return socket;
}

export async function startEngineeringSupervisor(config: EngineeringRunnerConfig) {
  engineering(config.mode);
  if (!isAbsolute(config.artefactStore)) throw new RunnerError("invalid_artefact");
  return openSupervisor(config, connectLauncher, LAUNCHER_TIMEOUT_MS);
}

export async function startTargetSupervisor(config: {
  releaseRoot: string;
  artefactStore: string;
  signal?: AbortSignal;
  socketPath?: string;
  queue?: QueueTicket;
}) {
  config.signal?.throwIfAborted();
  if (process.platform !== "linux") throw new RunnerError("unsupported_platform");
  if (!isAbsolute(config.artefactStore)) throw new RunnerError("invalid_artefact");
  const { image, limits, deadlines, managedReport } = await requireTargetBarrier(
    config.releaseRoot,
  );
  return openSupervisor(
    {
      artefactStore: config.artefactStore,
      image,
      limits,
      deadlines,
      ...(managedReport && { managedReport }),
      ...(config.queue && { queue: config.queue }),
    },
    (request) => connectLauncher(request, config.socketPath),
    deadlines.launcherChannelMs,
    config.signal,
  );
}

// Discovery checks the live launcher without taking its singleton lease.
export async function targetLauncherReady(
  root: string,
  store: string,
  socketPath: string,
  signal: AbortSignal,
) {
  try {
    const { image, limits, managedReport } = await requireTargetBarrier(root);
    signal.throwIfAborted();
    const socket = connectLauncher(
      { type: "check", image, store, limits, ...(managedReport && { managedReport }) },
      socketPath,
    );
    const cancel = armDeadline(socket, 500);
    const abort = () => socket.destroy(new RunnerError("stopped"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      const packet = (await launcherPackets(socket).next()).value;
      return (
        packet?.source === "launcher" && object(JSON.parse(packet.body.toString())).type === "ready"
      );
    } finally {
      signal.removeEventListener("abort", abort);
      cancel();
      socket.destroy();
    }
  } catch {
    return false;
  }
}

function armDeadline(socket: Socket, milliseconds: number) {
  const timer = setTimeout(() => socket.destroy(new RunnerError("launcher_timeout")), milliseconds);
  return () => clearTimeout(timer);
}

/**
 * What an outcome says about the plugin, for the lease and for each run. The broker releases the
 * code of a plugin only when it gets the start frame, so without that frame nothing of the plugin
 * ran, whatever went wrong. Then any time limit is `not_started`, and the same work can be asked
 * again. `started` is true as well when it is not certain.
 */
export function settledOutcome(outcome: string, started: boolean): string {
  if (started)
    return outcome === "runtime_timeout" || outcome === "not_started" ? "runtime_failed" : outcome;
  if (["runtime_timeout", "launcher_timeout", "wall_timeout"].includes(outcome))
    return "not_started";
  return outcome === "runtime_failed" ? "runner_unavailable" : outcome;
}

/** Transport seam used by the engineering entry point and the supervisor tests. */
export async function openSupervisor(
  config: Omit<EngineeringRunnerConfig, "mode"> & {
    deadlines?: typeof TARGET_DEADLINES;
    managedReport?: string;
    queue?: QueueTicket;
  },
  connect: (request: LaunchRequest) => Socket,
  launcherTimeoutMs: number,
  lifetime?: AbortSignal,
) {
  lifetime?.throwIfAborted();
  const limits = limitsFor(config.limits);
  const control = connect({
    type: "open",
    image: config.image,
    store: config.artefactStore,
    limits,
    ...(config.queue && { queue: config.queue }),
    ...(config.managedReport && { managedReport: config.managedReport }),
  });
  const controlFrames = launcherPackets(control);
  const cancelHandshake = armDeadline(control, launcherTimeoutMs);
  const abortControl = () => control.destroy(new RunnerError("stopped"));
  lifetime?.addEventListener("abort", abortControl, { once: true });
  let token: string;
  try {
    const packet = (await controlFrames.next()).value;
    if (packet?.source !== "launcher") throw new RunnerError("barrier_unavailable");
    const initial = object(JSON.parse(packet.body.toString("utf8")));
    if (initial.type === "closed" && typeof initial.outcome === "string") {
      throw new RunnerError(initial.outcome);
    }
    if (
      initial.type !== "lease" ||
      typeof initial.token !== "string" ||
      !TOKEN.test(initial.token)
    ) {
      throw new RunnerError("barrier_unavailable");
    }
    token = initial.token;
  } catch (error) {
    control.destroy();
    throw new RunnerError(
      error instanceof RunnerError ? settledOutcome(error.code, false) : "barrier_unavailable",
    );
  } finally {
    cancelHandshake();
    lifetime?.removeEventListener("abort", abortControl);
  }

  const active = new Map<string, { abort: AbortController; done: Promise<string> }>();
  let closed = false;
  let unhealthy = false;

  async function supervise(work: SupervisedWork, stop: AbortSignal): Promise<string> {
    let started = false;
    const outcome = await attempt(work, stop, (sent) => {
      started = sent;
    });
    return settledOutcome(outcome, started);
  }

  async function attempt(
    work: SupervisedWork,
    stop: AbortSignal,
    starting: (sent: boolean) => void,
  ): Promise<string> {
    const deadline = AbortSignal.timeout(config.deadlines?.workMs ?? WORK_TIMEOUT_MS);
    const signal = AbortSignal.any([stop, deadline, ...(work.signal ? [work.signal] : [])]);
    if (signal.aborted || !(await work.current(signal))) return "context_denied";
    if (signal.aborted) return "stopped";
    const channel = connect({
      type: "run",
      lease: token,
      installation: work.installation,
      digest: work.digest,
    });
    const cancelLauncher = armDeadline(channel, launcherTimeoutMs);
    const finish = new AbortController();
    const end = AbortSignal.any([signal, finish.signal]);
    const abortChannel = () => channel.destroy(new RunnerError("stopped"));
    lifetime?.addEventListener("abort", abortChannel, { once: true });
    let forced: string | undefined;
    function terminate(code: string) {
      forced ??= code;
      channel.end();
    }
    const onAbort = () => terminate(deadline.aborted ? "wall_timeout" : "stopped");
    signal.addEventListener("abort", onAbort, { once: true });
    const revoke = (async () => {
      try {
        while (!end.aborted && !forced) {
          await sleep(100, undefined, { signal: end });
          if (!(await work.current(end))) {
            terminate("context_denied");
            return;
          }
        }
      } catch {
        if (!end.aborted) terminate("dispatch_failed");
      }
    })();
    let outcome = "broker_failed";
    try {
      let ready = false;
      const broker = new JsonFrames(work.document ? DOCUMENT_FRAME_BYTES : undefined);
      for await (const packet of launcherPackets(channel)) {
        if (packet.source === "launcher") {
          const message = object(JSON.parse(packet.body.toString("utf8")));
          if (message.type !== "closed" || typeof message.outcome !== "string") {
            throw new RunnerError("protocol");
          }
          if (message.outcome === "cleanup_failed") {
            unhealthy = true;
            return message.outcome;
          }
          // The launcher closed first and kept the start frame from the broker.
          if (message.outcome === "not_started") starting(false);
          if (forced) return forced;
          broker.finish();
          if (message.outcome === "closed" || message.outcome === "broker_failed") return outcome;
          return message.outcome;
        }
        if (forced) continue;
        try {
          for (const value of broker.push(packet.body)) {
            const message = object(value);
            if (message.type === "ready" && !ready) {
              await work.start((input) => {
                end.throwIfAborted();
                if (ready) throw new RunnerError("protocol");
                starting(true);
                channel.write(
                  encode(
                    {
                      type: "start",
                      token: work.token,
                      input,
                      ...(work.result && { result: true }),
                      ...(work.document && { document: true }),
                    },
                    HOST_FRAME_BYTES,
                  ),
                );
                ready = true;
              }, end);
              if (!ready) throw new RunnerError("context_denied");
            } else if (typeof message.method === "string" && ready) {
              const call = request(value, work.token);
              const callMs =
                call.method === "connectors.call"
                  ? CONNECTOR_CALL_MS
                  : (config.deadlines?.callMs ?? CALL_TIMEOUT_MS);
              const callSignal = AbortSignal.any([end, AbortSignal.timeout(callMs)]);
              const reply = await Promise.race([
                work.call(call, callSignal),
                sleep(callMs, undefined, { ref: false }).then(() => {
                  throw new RunnerError("timeout");
                }),
              ]).catch((error: unknown) => {
                if (callSignal.aborted && !end.aborted) throw new RunnerError("timeout");
                throw error;
              });
              if (callSignal.aborted && !end.aborted) throw new RunnerError("timeout");
              end.throwIfAborted();
              if (!forced) channel.write(encode(reply));
            } else if (message.type === "end" && typeof message.outcome === "string") {
              if (Object.hasOwn(message, "result")) {
                if (!ready || message.outcome !== "complete" || !work.result)
                  throw new RunnerError("protocol");
                work.result(message.result);
              }
              outcome = message.outcome;
            } else {
              throw new RunnerError("protocol");
            }
          }
        } catch (error) {
          terminate(error instanceof RunnerError ? error.code : "dispatch_failed");
        }
      }
      if (forced) return forced;
      broker.finish();
      return "broker_failed";
    } catch (error) {
      return error instanceof RunnerError ? error.code : "broker_failed";
    } finally {
      cancelLauncher();
      finish.abort();
      signal.removeEventListener("abort", onAbort);
      lifetime?.removeEventListener("abort", abortChannel);
      channel.destroy();
      void revoke;
    }
  }

  return {
    run(work: SupervisedWork): Promise<string> {
      if (closed || unhealthy) return Promise.resolve("runner_unavailable");
      if (!UUID.test(work.installation) || !TOKEN.test(work.token) || !DIGEST.test(work.digest)) {
        return Promise.resolve("context_denied");
      }
      if (active.size >= MAX_CONCURRENT_PLUGINS || active.has(work.installation)) {
        return Promise.resolve("busy");
      }
      const abort = new AbortController();
      const done = supervise(work, abort.signal)
        .catch(() => "dispatch_failed")
        .finally(() => active.delete(work.installation));
      active.set(work.installation, { abort, done });
      return done;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      const running = [...active.values()];
      for (const { abort } of running) abort.abort();
      await Promise.all(running.map(({ done }) => done));
      if (lifetime?.aborted) {
        control.destroy();
        return;
      }
      lifetime?.addEventListener("abort", abortControl, { once: true });
      control.end();
      const cancel = armDeadline(control, launcherTimeoutMs);
      try {
        await controlFrames.next().catch(() => undefined);
      } finally {
        lifetime?.removeEventListener("abort", abortControl);
        cancel();
        control.destroy();
      }
    },
  };
}
