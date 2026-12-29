// SPDX-License-Identifier: AGPL-3.0-only
// The host side of code plugins, for the return rehearsal alone. It answers the web app on the
// socket of the real launcher and runs the one program of this rehearsal, which the reviewer key
// of the rehearsal signed, in this container: no network, no database, a read-only store.
// It proves nothing about isolation. That has its own workflow, on a real host.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [socketPath, store] = process.argv.slice(2);
const packet = (kind, line) => {
  const body = Buffer.from(line);
  const header = Buffer.alloc(5);
  header[0] = kind;
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
};
const launcher = (message) => packet(1, JSON.stringify(message));
const broker = (message) => packet(2, `${JSON.stringify(message)}\n`);

async function serve(socket) {
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const request = JSON.parse((await lines.next()).value);
  if (request.type === "open") {
    // The web app waits for the answer to its own end before it takes the next lease.
    socket.once("end", () => socket.end(launcher({ type: "closed", outcome: "closed" })));
    socket.write(launcher({ type: "lease", token: randomBytes(32).toString("hex") }));
    return;
  }
  if (request.type !== "run" || !/^[0-9a-f]{64}$/.test(request.digest))
    throw new Error("unexpected request");
  const program = join(store, `${request.digest}.mjs`);
  if (createHash("sha256").update(readFileSync(program)).digest("hex") !== request.digest)
    throw new Error("unexpected program");
  socket.write(broker({ type: "ready" }));
  const child = spawn(process.execPath, [program], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  const limit = setTimeout(() => child.kill("SIGKILL"), 10_000);
  child.stdin.on("error", () => {});
  child.stdin.write(`${(await lines.next()).value}\n`);
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const message = JSON.parse(line);
      if (message.type === "done") {
        socket.write(broker({ type: "end", outcome: "complete", result: message.result }));
        socket.end(launcher({ type: "closed", outcome: "closed" }));
        return;
      }
      // A question to Weft: the answer goes back to the program.
      socket.write(broker(message));
      child.stdin.write(`${(await lines.next()).value}\n`);
    }
    throw new Error("the program ended without a result");
  } finally {
    clearTimeout(limit);
    child.kill();
  }
}

rmSync(socketPath, { force: true });
net
  .createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    serve(socket).catch((error) => {
      console.error(`rehearsal launcher: ${error.message}`);
      socket.destroy();
    });
  })
  .listen(socketPath);
