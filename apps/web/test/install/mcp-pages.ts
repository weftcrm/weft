// SPDX-License-Identifier: AGPL-3.0-only
// Foreground probes for the install load test, on their own event loop.
import { Agent, get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

const { base, cookie, paths }: { base: string; cookie: string; paths: string[] } = workerData;
const pages = new Agent({ keepAlive: true, maxSockets: 2 });
const p95 = (xs: number[]) => xs.sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1] ?? Infinity;

async function sample(count: number) {
  return Promise.all(
    paths.map(async (path) => {
      const times = [];
      for (let i = 0; i < count; i++) {
        const start = performance.now();
        await new Promise<void>((resolve, reject) => {
          get(
            base + path,
            { agent: pages, headers: path === "/contacts" ? { cookie } : {} },
            (response) => {
              response.on("error", reject);
              response.on("end", () => {
                if (response.statusCode !== 200)
                  reject(new Error("Page failed " + path + " " + response.statusCode));
                else resolve();
              });
              response.resume();
            },
          ).on("error", reject);
        });
        times.push(performance.now() - start);
        await delay(30);
      }
      return p95(times);
    }),
  );
}

parentPort?.on("message", async (count: number) => {
  parentPort?.postMessage(await sample(count));
});
