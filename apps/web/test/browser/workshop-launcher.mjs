// SPDX-License-Identifier: AGPL-3.0-only
// Loaded only by the sealed S42 child. Replace the Linux socket transport,
// keeping the production web app, supervisor, integrity checks and host gate.
// Never execute uploaded code here. The only program is the checked-in sample.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const sample = fileURLToPath(new URL("../../../../examples/workshop/plugin.mjs", import.meta.url));
const digest = createHash("sha256").update(readFileSync(sample)).digest("hex");
function packet(type, object) {
  const payload = Buffer.from(JSON.stringify(object) + "\n");
  const header = Buffer.alloc(5);
  header[0] = type;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
const address = process.env.WORKSHOP_SOCKET;
const server = net.createServer(async (socket) => {
  socket.on("error", () => {});
  try {
    const reader = createInterface({ input: socket })[Symbol.asyncIterator]();
    const message = JSON.parse((await reader.next()).value);
    if (message.type === "open") {
      socket.write(packet(1, { type: "lease", token: randomBytes(32).toString("hex") }));
      return;
    }
    if (message.type !== "run" || message.digest !== digest) throw Error("unexpected sample");
    socket.write(packet(2, { type: "ready" }));
    const input = (await reader.next()).value;
    const reply = JSON.parse(
      execFileSync(process.execPath, [sample], {
        env: {},
        timeout: 3000,
        input: input + "\n",
        encoding: "utf8",
      }),
    );
    if (reply.type !== "done" || reply.token !== JSON.parse(input).token)
      throw Error("invalid reply");
    socket.write(packet(2, { type: "end", outcome: "complete", result: reply.result }));
    socket.end(packet(1, { type: "closed", outcome: "closed" }));
  } catch {
    socket.destroy();
  }
});
await new Promise((resolve, reject) => server.once("error", reject).listen(address, resolve));
server.unref();
const connect = net.createConnection;
net.createConnection = (first, ...rest) =>
  connect(
    first?.path === "/run/weft-plugin-launcher.sock" ? { ...first, path: address } : first,
    ...rest,
  );
syncBuiltinESMExports();
