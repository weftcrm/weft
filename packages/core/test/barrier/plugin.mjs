// SPDX-License-Identifier: AGPL-3.0-only
// Bounded canaries. Each probe runs only in the barrier test container.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, statfs, writeFile } from "node:fs/promises";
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
    case "memory":
    case "aggregate-memory": {
      const pages = [];
      const aggregate = input.probe === "aggregate-memory";
      for (let i = 0; i < (aggregate ? 40 : 80); i++) {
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
      if (
        process.getuid() === 65534 &&
        process.getgid() === 65534 &&
        tmp.bsize * tmp.blocks === 16 * 1024 * 1024 &&
        root?.split(" ")[5].split(",").includes("ro") &&
        (await refused(
          () => writeFile(new URL(import.meta.url), "fixture"),
          ["EROFS", "EACCES"],
        )) &&
        (await refused(() => readFile(input.canary), ["ENOENT"])) &&
        (await refused(() => writeFile(input.canary, "fixture"), ["ENOENT", "EROFS"]))
      )
        done();
      break;
    }
    case "network": {
      const socket = net.createConnection({ host: input.host, port: input.port });
      socket.setTimeout(1_000, () => socket.destroy(new Error("network probe timeout")));
      if (await refused(() => once(socket, "connect"), ["ENETUNREACH", "EHOSTUNREACH"])) done();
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
