// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { checkedResponse } from "@weft/plugin-sdk";
import {
  cleanContainer,
  containerOptions,
  copyArtefact,
  DOCKER,
  DOCKER_HOST,
  docker,
  ENV,
  engineering,
  groupLimits,
  limitsFor,
  verifyContainer,
} from "./linux.ts";
import {
  CALL_TIMEOUT_MS,
  encode,
  frames,
  MAX_REQUESTS,
  object,
  RunnerError,
  request,
  TOKEN,
} from "./protocol.ts";

async function broker(): Promise<void> {
  const [name, mode, store, directory, digest, image, config] = process.argv.slice(2);
  if (!name || !store || !directory || !digest || !image || !config)
    throw new RunnerError("protocol");
  engineering(mode);
  const group = (await readFile("/proc/self/cgroup", "utf8")).trim();
  if (group !== `0::/system.slice/${name}-broker.scope`)
    throw new RunnerError("barrier_unavailable");
  await groupLimits(`/sys/fs/cgroup/system.slice/${name}-broker.scope`, 128, 32, 100);
  const limits = limitsFor(JSON.parse(config));
  // Keep the control pipe draining even when the plugin is idle. EOF means
  // the supervisor died or stopped the work, so descendants must be reaped.
  let accept: ((value: unknown) => void) | undefined;
  const disconnected = new AbortController();
  const readControl = async () => {
    try {
      for await (const value of frames(process.stdin)) {
        if (!accept) throw new RunnerError("protocol");
        const receive = accept;
        accept = undefined;
        receive(value);
      }
    } finally {
      disconnected.abort();
    }
  };
  void readControl().catch(() => undefined);
  function nextControl(): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (disconnected.signal.aborted) {
        reject(new RunnerError("stopped"));
        return;
      }
      const onClose = () => reject(new RunnerError("stopped"));
      disconnected.signal.addEventListener("abort", onClose, { once: true });
      accept = (value) => {
        disconnected.signal.removeEventListener("abort", onClose);
        resolve(value);
      };
    });
  }
  const path = await copyArtefact(store, digest, directory).catch(async (error) => {
    await rm(directory, { recursive: true, force: true });
    throw error;
  });
  let attached: ReturnType<typeof spawn> | undefined;
  let outcome = "stopped";
  try {
    await docker(containerOptions(name, image, path, limits));
    const child = spawn(DOCKER, [...DOCKER_HOST, "start", "-ai", name], {
      env: ENV,
      stdio: ["pipe", "pipe", "ignore"],
    });
    attached = child;
    child.stdout.on("error", () => undefined);
    const stop = () => child.stdout.destroy(new RunnerError("stopped"));
    disconnected.signal.addEventListener("abort", stop, { once: true });
    child.on("error", () => child.stdout.destroy(new RunnerError("runtime_failed")));
    child.stdin.on("error", () => child.stdout.destroy(new RunnerError("plugin_exited")));
    await verifyContainer(name, limits);
    if (disconnected.signal.aborted) throw new RunnerError("stopped");
    const initial = nextControl();
    process.stdout.write(encode({ type: "ready" }));
    const start = object(await initial);
    if (typeof start.token !== "string" || !TOKEN.test(start.token)) {
      throw new RunnerError("context_denied");
    }
    const token = start.token;
    child.stdin.write(`1${encode(start)}`);
    let remaining = MAX_REQUESTS;
    for await (const value of frames(child.stdout)) {
      const message = object(value);
      if (message.token === token && message.type === "done" && Object.keys(message).length === 2) {
        outcome = "complete";
        break;
      }
      if (remaining-- === 0) throw new RunnerError("rate");
      const call = request(value, token);
      const answer = nextControl();
      process.stdout.write(encode(call));
      const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
      let abort: (() => void) | undefined;
      try {
        const reply = await Promise.race([
          answer,
          new Promise<never>((_, reject) => {
            abort = () => reject(new RunnerError("timeout"));
            timeout.addEventListener("abort", abort, { once: true });
          }),
        ]);
        child.stdin.write(encode(checkedResponse(reply, call.id)));
      } finally {
        if (abort) timeout.removeEventListener("abort", abort);
      }
    }
    if (outcome !== "complete") {
      const status = await docker(["wait", name]);
      const oom = await docker(["inspect", "--format", "{{.State.OOMKilled}}", name]);
      outcome =
        oom === "true"
          ? "memory_limit"
          : status === "152"
            ? "cpu_limit"
            : status === "137"
              ? "plugin_killed"
              : "plugin_exited";
    }
  } catch (error) {
    outcome = error instanceof RunnerError ? error.code : "runtime_failed";
  } finally {
    attached?.kill("SIGKILL");
    await cleanContainer(name);
    await rm(directory, { recursive: true, force: true });
  }
  process.stdout.write(encode({ type: "end", outcome }));
}

await broker().catch((error: unknown) => {
  process.stdout.write(
    encode({
      type: "end",
      outcome: error instanceof RunnerError ? error.code : "runtime_failed",
    }),
  );
  process.exitCode = 1;
});
// An outstanding control read must not keep a finished broker alive.
process.stdin.destroy();
