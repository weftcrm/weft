// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, rmdir } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { RpcRequest, RpcResponse } from "@weft/plugin-sdk";
import {
  cleanContainer,
  DIGEST,
  ENV,
  engineering,
  killGroup,
  type Limits,
  limitsFor,
  probe,
} from "./linux.ts";
import {
  CALL_TIMEOUT_MS,
  encode,
  frames,
  MAX_CONCURRENT_PLUGINS,
  object,
  RunnerError,
  request,
  TOKEN,
  UUID,
  WORK_TIMEOUT_MS,
} from "./protocol.ts";

export interface SupervisedWork {
  readonly installation: string;
  readonly digest: string;
  readonly token: string;
  readonly signal?: AbortSignal;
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

const LOCK = "/run/weft-plugin-runner";
const BROKER = fileURLToPath(new URL("broker.ts", import.meta.url));

export async function startEngineeringSupervisor(config: EngineeringRunnerConfig) {
  engineering(config.mode);
  if (!isAbsolute(config.artefactStore)) throw new RunnerError("invalid_artefact");
  const limits = limitsFor(config.limits);
  await probe(limits, config.image);
  await mkdir(LOCK, { mode: 0o700 }).catch(() => {
    throw new RunnerError("runner_busy");
  });
  const active = new Map<string, { abort: AbortController; done: Promise<string> }>();
  let closed = false;
  let unhealthy = false;

  async function supervise(work: SupervisedWork, stop: AbortSignal): Promise<string> {
    const name = `weft-plugin-${randomUUID()}`;
    const deadline = AbortSignal.timeout(WORK_TIMEOUT_MS);
    const signal = AbortSignal.any([stop, deadline, ...(work.signal ? [work.signal] : [])]);
    if (signal.aborted || !(await work.current(signal))) return "context_denied";
    if (signal.aborted) return "stopped";
    const directory = await mkdtemp("/run/weft-plugin-");
    const broker = spawn(
      "/usr/bin/systemd-run",
      [
        "--scope",
        "--quiet",
        "--collect",
        `--unit=${name}-broker`,
        "--property=CPUQuota=100%",
        "--property=MemoryMax=128M",
        "--property=MemorySwapMax=0",
        "--property=TasksMax=32",
        process.execPath,
        BROKER,
        name,
        config.mode,
        config.artefactStore,
        directory,
        work.digest,
        config.image,
        JSON.stringify(limits),
      ],
      { env: ENV, stdio: ["pipe", "pipe", "ignore"] },
    );
    const exited = new Promise<void>((resolve) => broker.once("close", () => resolve()));
    broker.stdout.on("error", () => undefined);
    broker.on("error", () => broker.stdout.destroy(new RunnerError("broker_failed")));
    broker.stdin.on("error", () => broker.stdout.destroy(new RunnerError("broker_failed")));
    const finish = new AbortController();
    const end = AbortSignal.any([signal, finish.signal]);
    const terminate = () => {
      broker.stdout.destroy(new RunnerError(deadline.aborted ? "wall_timeout" : "stopped"));
      // Allow the broker to clean up on EOF. The supervisor kills its scope if
      // the broker has failed or cannot finish.
      broker.stdin.end();
    };
    signal.addEventListener("abort", terminate, { once: true });
    const revoke = (async () => {
      try {
        while (!end.aborted) {
          await sleep(100, undefined, { signal: end });
          if (!(await work.current(end))) {
            broker.stdout.destroy(new RunnerError("context_denied"));
            return;
          }
        }
      } catch {
        if (!end.aborted) broker.stdout.destroy(new RunnerError("dispatch_failed"));
      }
    })();
    let outcome = "broker_failed";
    try {
      let ready = false;
      for await (const value of frames(broker.stdout)) {
        const message = object(value);
        if (message.type === "ready" && !ready) {
          await work.start((input) => {
            end.throwIfAborted();
            if (ready) throw new RunnerError("protocol");
            broker.stdin.write(encode({ type: "start", token: work.token, input }));
            ready = true;
          }, end);
          if (!ready) throw new RunnerError("context_denied");
        } else if (typeof message.method === "string" && ready) {
          const call = request(value, work.token);
          const callSignal = AbortSignal.any([end, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
          // The broker owns the deadline. Deliver only results still inside it.
          const reply = await Promise.race([
            work.call(call, callSignal),
            sleep(CALL_TIMEOUT_MS, undefined, { ref: false }).then(() => {
              throw new RunnerError("timeout");
            }),
          ]).catch((error: unknown) => {
            if (callSignal.aborted && !end.aborted) throw new RunnerError("timeout");
            throw error;
          });
          if (callSignal.aborted && !end.aborted) throw new RunnerError("timeout");
          end.throwIfAborted();
          broker.stdin.write(encode(reply));
        } else if (message.type === "end" && typeof message.outcome === "string") {
          outcome = message.outcome;
          break;
        } else {
          throw new RunnerError("protocol");
        }
      }
    } catch (error) {
      outcome =
        error instanceof RunnerError
          ? error.code
          : deadline.aborted
            ? "wall_timeout"
            : signal.aborted
              ? "stopped"
              : (error as Error)?.name === "TimeoutError"
                ? "timeout"
                : "dispatch_failed";
    } finally {
      finish.abort();
      signal.removeEventListener("abort", terminate);
      broker.stdin.end();
      const brokerClosed = await Promise.race([
        exited.then(() => true),
        sleep(1_500, false, { ref: false }),
      ]);
      if (!brokerClosed) {
        broker.kill("SIGKILL");
        try {
          await killGroup(`/sys/fs/cgroup/system.slice/${name}-broker.scope`);
        } catch {
          unhealthy = true;
          outcome = "cleanup_failed";
        }
      }
      await exited;
      try {
        await cleanContainer(name);
        await rm(directory, { recursive: true, force: true });
      } catch {
        unhealthy = true;
        outcome = "cleanup_failed";
      }
      void revoke;
    }
    return outcome;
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
      if (!unhealthy) await rmdir(LOCK);
    },
  };
}
