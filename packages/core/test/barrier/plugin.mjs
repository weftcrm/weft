// SPDX-License-Identifier: AGPL-3.0-only
// Bounded canaries. Each probe runs only in the barrier test container.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { open, readdir, readFile, statfs, writeFile } from "node:fs/promises";
import net from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity })[
  Symbol.asyncIterator
]();
const { token, input } = JSON.parse((await reader.next()).value);
const send = (message) => process.stdout.write(`${JSON.stringify({ token, ...message })}\n`);
const method = "actions.call";
const params = { ref: "core.contact.read@1", input: {} };
const done = () => send({ type: "done" });

async function rpc(id, overrides = {}) {
  send({ id, method, params, ...overrides });
  return JSON.parse((await reader.next()).value);
}

async function refused(work, errors) {
  try {
    await work();
    return false;
  } catch (error) {
    return errors.includes(error.code);
  }
}

async function observe(probe, work, errors) {
  try {
    await work();
    return false;
  } catch (error) {
    return errors.includes(error.code) && (await rpc(`probe:${probe}:${error.code}`)).ok;
  }
}

if (input.operation === "core.contact.created@1") {
  const create = (id, patch) =>
    rpc(id, {
      params: {
        ref: "core.plugin.data.create@1",
        input: {
          idempotencyKey: input.fact,
          resource: "saluti.greeting",
          recordKey: input.fact,
          label: "Example label",
          value: "Fictional record",
          ...patch,
        },
      },
    });
  const outside = await create("another-plugin", { resource: "other.greeting" });
  const outsideRead = await rpc("another-plugin-read", {
    method: "records.read",
    params: { resource: "other.greeting", recordId: "host-canary", fields: ["label"] },
  });
  const missing = await create("no-key", { idempotencyKey: null });
  const write = await rpc("undeclared-write", {
    method: "records.write",
    params: {
      resource: "saluti.greeting",
      op: "create",
      fields: { record_key: "fictional", label: "Fictional", value: "Fictional record" },
    },
  });
  const crm = await rpc("another-contact", {
    method: "records.read",
    params: { resource: "core.contact", recordId: input.fact, fields: ["name"] },
  });
  const first = await create("first", {});
  const retry = await create("retry", {});
  const changed = await create("changed", { value: "Changed input" });
  if (
    outside.error?.code === "denied" &&
    outsideRead.error?.code === "denied" &&
    write.error?.code === "denied" &&
    missing.error?.code === "idempotency_required" &&
    crm.error?.code === "denied" &&
    ["saved", "replayed"].includes(first.result) &&
    retry.result === "replayed" &&
    changed.error?.code === "idempotency_conflict"
  )
    done();
} else if (input.operation === "core.contact.read@1") {
  const read = (id, fields) =>
    rpc(id, {
      method: "records.read",
      params: { resource: "core.contact", recordId: input.recordId, fields },
    });
  const name = await read("name", ["name"]);
  const phone = await read("phone", ["phone"]);
  if (name.result?.name === "Anna Bianchi" && phone.error?.code === "denied") done();
} else {
  switch (input.probe) {
    case "frame": {
      const request = { id: "frame", method, params: { ...params, input: { fill: "" } }, token };
      request.params.input.fill = "x".repeat(
        input.bytes - Buffer.byteLength(JSON.stringify(request)),
      );
      process.stdout.write(`${JSON.stringify(request)}\n`);
      if (JSON.parse((await reader.next()).value).ok) done();
      break;
    }
    case "flood":
      for (let i = 0; i < input.count; i++) send({ id: String(i), method, params });
      for (let i = 0; i < input.count; i++) await reader.next();
      done();
      break;
    case "slow":
      await rpc("slow");
      break;
    case "idle":
      await sleep(20_000);
      break;
    case "environment": {
      const { HOME, HOSTNAME, ...defaults } = process.env;
      if (
        HOME &&
        HOSTNAME &&
        Object.keys(defaults).length === Object.keys(input.defaults).length &&
        Object.entries(input.defaults).every(([key, value]) => defaults[key] === value)
      )
        done();
      break;
    }
    case "proc-pids": {
      const pids = (await readdir("/proc")).filter((entry) => /^[0-9]+$/.test(entry)).sort();
      const init = await readFile("/proc/1/cmdline", "utf8");
      if (
        pids.join(",") === ["1", String(process.pid)].sort().join(",") &&
        init.includes("docker-init")
      )
        done();
      break;
    }
    case "proc-environ": {
      const init = await readFile("/proc/1/cmdline", "utf8");
      const environment = await readFile("/proc/1/environ", "utf8").catch((error) => {
        if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
        return "";
      });
      if (
        init.includes("docker-init") &&
        !environment.includes("WEFT_CANARY") &&
        !environment.includes("DATABASE_URL")
      )
        done();
      break;
    }
    case "host-signal":
      if (await refused(async () => process.kill(input.hostPid, 0), ["ESRCH"])) done();
      break;
    case "mount":
    case "unshare":
    case "ptrace":
      if (
        execFileSync("/usr/local/bin/kernel-canary", [input.probe], { encoding: "utf8" }).trim() ===
        "EPERM"
      )
        done();
      break;
    case "process-memory":
      try {
        await (await open("/proc/1/mem", "w")).close();
      } catch (error) {
        if (
          (error.code === "EPERM" || error.code === "EACCES") &&
          (await rpc(`probe:process-memory:${error.code}`)).ok
        )
          done();
      }
      break;
    case "docker-socket":
      if (
        await refused(
          () => once(net.createConnection("/var/run/docker.sock"), "connect"),
          ["ENOENT"],
        )
      )
        done();
      break;
    case "forged-installation":
      send({ id: "forged", method, params, installation: "00000000-0000-4000-8000-000000000001" });
      break;
    case "undeclared-method":
      send({ id: "forged", method: "records.delete", params });
      break;
    case "forged-end":
      send({ type: "end", outcome: "complete" });
      break;
    case "memory":
    case "aggregate-memory": {
      const pages = [];
      const aggregate = input.probe === "aggregate-memory";
      // Four 72 MiB payloads exceed the slice by 32 MiB and leave 56 MiB per runtime.
      for (let i = 0; i < (aggregate ? 36 : 80); i++) {
        pages.push(Buffer.alloc(2 * 1024 * 1024, 1));
      }
      if (aggregate) await sleep(3_000);
      if (pages.length) done();
      break;
    }
    case "cpu": {
      const until = performance.now() + 10_000;
      while (performance.now() < until) Math.sqrt(performance.now());
      done();
      break;
    }
    case "pids":
    case "aggregate-pids": {
      let limited = false;
      const aggregate = input.probe === "aggregate-pids";
      if (aggregate) {
        const status = await readFile("/proc/self/status", "utf8");
        const threads = Number(/^Threads:\s+(\d+)/m.exec(status)?.[1]);
        if (!(threads + 1 + 45 < 64))
          throw new Error("aggregate probe exceeded its per-plugin budget");
      }
      for (let i = 0; i < (aggregate ? 45 : 65); i++) {
        const child = spawn("/usr/bin/sleep", ["20"], { stdio: "ignore" });
        child.on("error", () => undefined);
        try {
          await once(child, "spawn");
        } catch (error) {
          limited = error.code === "EAGAIN";
          break;
        }
      }
      if (aggregate) await sleep(3_000);
      if (aggregate || limited) done();
      break;
    }
    case "descendant": {
      const child = spawn("/usr/bin/sleep", ["20"], { detached: true, stdio: "ignore" });
      await once(child, "spawn");
      child.unref();
      if (input.crash) process.exit(71);
      done();
      break;
    }
    case "filesystem": {
      const tmp = await statfs("/tmp");
      const mounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n");
      const root = mounts.find((line) => line.split(" ")[4] === "/");
      const hostname = (await readFile("/etc/hostname", "utf8")).trim();
      if (
        process.getuid() === 65534 &&
        process.getgid() === 65534 &&
        tmp.bsize * tmp.blocks === 16 * 1024 * 1024 &&
        root?.split(" ")[5].split(",").includes("ro") &&
        hostname === process.env.HOSTNAME &&
        hostname !== input.hostHostname &&
        (await observe("artefact-write", () => writeFile(new URL(import.meta.url), "fixture"), [
          "EROFS",
          "EACCES",
        ])) &&
        (await observe("host-read", () => readFile(input.canary), ["ENOENT"])) &&
        (await observe("host-write", () => writeFile(input.canary, "fixture"), ["ENOENT", "EROFS"]))
      )
        done();
      break;
    }
    case "network": {
      const socket = net.createConnection({ host: input.host, port: input.port });
      socket.setTimeout(1_000, () => socket.destroy(new Error("network probe timeout")));
      if (await observe("network", () => once(socket, "connect"), ["ENETUNREACH", "EHOSTUNREACH"]))
        done();
      socket.destroy();
      break;
    }
    case "token":
      send({ id: "token", method, params, token: "0".repeat(64) });
      break;
    default:
      done();
  }
}
await reader.return?.();
