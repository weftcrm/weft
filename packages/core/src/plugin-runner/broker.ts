// SPDX-License-Identifier: AGPL-3.0-only
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { Socket } from "node:net";
import { checkedResponse } from "@weft/plugin-sdk";
import { LAUNCHER_SOCKET, MCP_LAUNCHER_SOCKET } from "./launcher-protocol.ts";
import { groupLimits, noCapabilities } from "./linux.ts";
import {
  CALL_TIMEOUT_MS,
  DOCUMENT_FRAME_BYTES,
  encode,
  frames,
  HOST_FRAME_BYTES,
  MAX_REQUESTS,
  object,
  RunnerError,
  request,
  TOKEN,
} from "./protocol.ts";
import { CONNECTOR_CALL_MS } from "./target-profile.ts";

async function broker(): Promise<void> {
  const [name, uid, gid] = process.argv.slice(2);
  const group = (await readFile("/proc/self/cgroup", "utf8")).trim();
  const status = await readFile("/proc/self/status", "utf8");
  if (
    !name ||
    !uid ||
    !gid ||
    !process.getuid?.() ||
    process.getuid() !== Number(uid) ||
    process.getgid?.() !== Number(gid) ||
    group !== `0::/system.slice/${name}-broker.scope` ||
    !/^NoNewPrivs:\s+1$/m.test(status) ||
    !new RegExp(`^Uid:[ \\t]+${uid}[ \\t]+${uid}[ \\t]+${uid}[ \\t]+${uid}$`, "m").test(status) ||
    !new RegExp(`^Gid:[ \\t]+${gid}[ \\t]+${gid}[ \\t]+${gid}[ \\t]+${gid}$`, "m").test(status) ||
    !/^Groups:[ \t]*$/m.test(status) ||
    !noCapabilities(status)
  )
    throw new RunnerError("barrier_unavailable");
  for (const path of [LAUNCHER_SOCKET, MCP_LAUNCHER_SOCKET, "/var/run/docker.sock"]) {
    if (
      await access(path, constants.W_OK).then(
        () => true,
        () => false,
      )
    ) {
      throw new RunnerError("barrier_unavailable");
    }
  }
  const network = (await readFile("/proc/self/net/dev", "utf8")).trim().split("\n").slice(2);
  if (network.length !== 1 || !/^\s*lo:/.test(network[0] ?? "")) {
    throw new RunnerError("barrier_unavailable");
  }
  await groupLimits(`/sys/fs/cgroup/system.slice/${name}-broker.scope`, 128, 32, 100, false);
  const fromPlugin = new Socket({ fd: 3, readable: true, writable: false });
  const toPlugin = new Socket({ fd: 4, readable: false, writable: true });
  fromPlugin.on("error", () => undefined);
  toPlugin.on("error", () => fromPlugin.destroy(new RunnerError("plugin_exited")));
  // Keep the control pipe draining even when the plugin is idle. EOF means
  // the supervisor died or stopped the work, so descendants must be reaped.
  let accept: ((value: unknown) => void) | undefined;
  const disconnected = new AbortController();
  const readControl = async () => {
    try {
      for await (const value of frames(process.stdin, HOST_FRAME_BYTES)) {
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
  let outcome = "plugin_exited";
  let completion: { result: unknown } | undefined;
  // Only the host asks for a document. A call of the plugin keeps its own limit in `request`.
  let answerBytes: number | undefined;
  try {
    disconnected.signal.addEventListener(
      "abort",
      () => {
        fromPlugin.destroy(new RunnerError("stopped"));
      },
      { once: true },
    );
    const initial = nextControl();
    process.stdout.write(encode({ type: "ready" }));
    const start = object(await initial);
    if (typeof start.token !== "string" || !TOKEN.test(start.token)) {
      throw new RunnerError("context_denied");
    }
    const token = start.token;
    if (start.result === true && start.document === true) answerBytes = DOCUMENT_FRAME_BYTES;
    toPlugin.write(`1${encode(start, HOST_FRAME_BYTES)}`);
    let remaining = MAX_REQUESTS;
    for await (const value of frames(fromPlugin, answerBytes)) {
      const message = object(value);
      if (
        message.token === token &&
        message.type === "done" &&
        (Object.keys(message).length === 2 ||
          (start.result === true &&
            Object.keys(message).length === 3 &&
            Object.hasOwn(message, "result")))
      ) {
        if (Object.hasOwn(message, "result")) completion = { result: message.result };
        outcome = "complete";
        break;
      }
      if (remaining-- === 0) throw new RunnerError("rate");
      const call = request(value, token);
      const answer = nextControl();
      process.stdout.write(encode(call));
      const timeout = AbortSignal.timeout(
        call.method === "connectors.call" ? CONNECTOR_CALL_MS : CALL_TIMEOUT_MS,
      );
      let abort: (() => void) | undefined;
      try {
        const reply = await Promise.race([
          answer,
          new Promise<never>((_, reject) => {
            abort = () => reject(new RunnerError("timeout"));
            timeout.addEventListener("abort", abort, { once: true });
          }),
        ]);
        toPlugin.write(encode(checkedResponse(reply, call.id)));
      } finally {
        if (abort) timeout.removeEventListener("abort", abort);
      }
    }
  } catch (error) {
    outcome = error instanceof RunnerError ? error.code : "runtime_failed";
  } finally {
    fromPlugin.destroy();
    toPlugin.destroy();
  }
  process.stdout.write(encode({ type: "end", outcome, ...completion }, answerBytes));
}

await broker().catch((error: unknown) => {
  const code = (error as { code?: string })?.code;
  if (code && /^[A-Za-z0-9_]+$/.test(code)) console.error(`weft broker startup: ${code}`);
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
