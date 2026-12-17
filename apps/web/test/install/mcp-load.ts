// SPDX-License-Identifier: AGPL-3.0-only
// Run only with a disposable installation and no other benchmark on the host.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { connect, type TLSSocket } from "node:tls";
import { Worker } from "node:worker_threads";
import type pg from "pg";
import { latencyFloorMs, median, pagePaths, salesRounds, summarizeLatency } from "./mcp-latency.ts";
import { measurePages, type SalesWrite, salesPressure } from "./mcp-pressure.ts";

const invalid = () => "wfa_" + randomBytes(32).toString("base64url");
export async function load(
  admin: pg.Client,
  base: string,
  company: string,
  owner: string,
  cookie: string,
  connection: string,
  salesWrite?: SalesWrite,
) {
  // The burst client creates twenty requests in one turn. Its event loop
  // must never be responsible for recording when a page finishes.
  const pages = new Worker(new URL("./mcp-pages.ts", import.meta.url), {
    workerData: { base, cookie, paths: pagePaths },
  });
  async function sample(count: number): Promise<number[][]> {
    const reply = once(pages, "message");
    pages.postMessage(count);
    const [times] = await reply;
    if (!Array.isArray(times) || times.length !== pagePaths.length)
      throw new Error("Incomplete page measurements");
    return times;
  }
  // Alternate which interval runs first to balance warm-up and runner
  // drift. Idle and loaded intervals use the same grouping of probes.
  const rounds = salesWrite ? salesRounds : 1;
  const samples = [];
  try {
    await sample(100);
    for (let i = 0; i < rounds; i++) {
      const loadedFirst = i % 2 === 1;
      const before = loadedFirst ? undefined : await measurePages(sample);
      const mode =
        [
          "full",
          "without-writes",
          "sales-only",
          "without-authorize",
          "without-backchannel",
          "without-web",
          "paced",
          "without-writes",
          "full",
        ][i] ?? "full";
      console.log("Trial traffic", mode);
      const loaded = await underLoad(mode);
      const baseline = before ?? (await measurePages(sample));
      samples.push({ baseline, loaded });
      console.log("Pair", i + 1, loadedFirst ? "loaded first" : "baseline first");
      for (const [index, path] of pagePaths.entries())
        console.log(
          path,
          "p95 ms, baseline and loaded",
          baseline[index]?.toFixed(2),
          loaded[index]?.toFixed(2),
        );
    }
  } finally {
    await pages.terminate();
  }
  const affected: Record<string, number> = {};
  let failed = false;
  for (const [i, path] of pagePaths.entries()) {
    const result = summarizeLatency(
      samples.map(({ baseline, loaded }) => ({
        baseline: baseline[i] ?? NaN,
        loaded: loaded[i] ?? NaN,
      })),
    );
    console.log(
      path,
      "paired median p95 change",
      result.ms.toFixed(2),
      "ms",
      result.percent.toFixed(2),
      "%",
      result.over,
      "of",
      rounds,
      "pairs over both limits",
    );
    affected[path] = result.over;
    if (result.failed) failed = true;
  }
  // CI combines the three fresh installs. Standalone runs enforce the
  // same per-page rule locally. Only latency gets a cross-runner verdict.
  const report = process.env.WEFT_MCP_LATENCY_REPORT;
  if (report && salesWrite) {
    for (const [page, count] of Object.entries(affected)) {
      if (count > rounds / 2)
        console.log(
          `::warning::${page} p95 crossed both limits in ${count} of ${rounds} pairs on this runner`,
        );
    }
    writeFileSync(report, JSON.stringify(affected), { flag: "wx" });
    return;
  }
  if (failed)
    throw new Error(
      `Page p95 grew by more than 20% and at least ${latencyFloorMs} ms in a majority of pairs`,
    );

  async function underLoad(mode: string) {
    const { hostname, port } = new URL(base);
    const sockets = new Set<TLSSocket>();
    const background = new Set<Promise<void>>();
    const failures = new Set<string>();
    const counts = new Map<string, number>();
    function partial(header: boolean) {
      const socket = connect(
        { host: hostname, servername: hostname, port: Number(port || 443) },
        () => {
          socket.write(
            header
              ? `GET /sign-in HTTP/1.1\r\nHost: ${hostname}\r\nX-Test: `
              : `POST /mcp HTTP/1.1\r\nHost: ${hostname}\r\nAuthorization: Bearer ${invalid()}\r\nAccept: application/json, text/event-stream\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`,
          );
        },
      );
      sockets.add(socket);
      socket.setTimeout(3000, () => socket.destroy());
      socket.on("error", () => failures.add("TLS"));
      socket.on("close", () => sockets.delete(socket));
      socket.resume();
    }
    const client = randomUUID();
    function flood(path: string, data?: string) {
      if (
        mode === "sales-only" ||
        (mode === "without-web" && path !== "/mcp") ||
        (mode === "without-authorize" && path.startsWith("/oauth/authorize")) ||
        (mode === "without-backchannel" && (path === "/oauth/register" || path === "/oauth/token"))
      )
        return;
      const type =
        path === "/oauth/token" ? "application/x-www-form-urlencoded" : "application/json";
      const job = fetch(base + path, {
        method: data ? "POST" : "GET",
        redirect: "manual",
        headers: {
          "content-type": type,
          ...(path === "/mcp"
            ? {
                authorization: "Bearer " + invalid(),
                accept: "application/json, text/event-stream",
              }
            : {}),
        },
        body: data ?? null,
        signal: AbortSignal.timeout(10000),
      })
        .then(async (response) => {
          await response.arrayBuffer();
          if (response.status >= 500) failures.add(path.split("?")[0] ?? "HTTP");
          counts.set(String(response.status), (counts.get(String(response.status)) ?? 0) + 1);
        })
        .catch(() => {
          failures.add("HTTP");
        });
      background.add(job);
      void job.finally(() => background.delete(job));
    }
    const sales = mode === "without-writes" ? undefined : salesWrite && salesPressure(salesWrite);
    const durations: number[] = [];
    const burst = () => {
      sales?.burst();
      const start = performance.now();
      for (let i = 0; i < (mode === "paced" ? 1 : 4); i++) {
        flood("/mcp", '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
        flood(
          "/oauth/authorize?client_id=" +
            client +
            "&redirect_uri=https%3A%2F%2Fclient.example.test%2F",
        );
        flood(
          "/oauth/token",
          "grant_type=refresh_token&client_id=" +
            client +
            "&refresh_token=wfr_" +
            randomBytes(32).toString("base64url"),
        );
        flood(
          "/oauth/register",
          JSON.stringify({
            client_name: "Fixture",
            redirect_uris: ["https://client.example.test/"],
            token_endpoint_auth_method: "none",
          }),
        );
        flood("/confirm/" + randomUUID());
      }
      durations.push(performance.now() - start);
    };
    // Expired delivery jobs exercise bounded worker cleanup without sending
    // anything to a real provider, including when a test host has Internet access.
    await admin.query(
      `with devices as(
   insert into weft.push_devices(company_id,person,session_id,label,locale,endpoint,p256dh,auth)
   select $1,$2,(select id from weft_auth.sessions where user_id=$2 limit 1),'Fixture','en',
     'https://web.push.apple.com/'||gen_random_uuid(), 'B'||repeat('a',86),repeat('a',22)
   from generate_series(1,1000) returning id
 ) insert into weft.push_queue(company_id,device,connected,queued)
   select $1,id,$3,now()-interval '16 minutes' from devices`,
      [company, owner, connection],
    );
    const timer = setInterval(burst, mode === "paced" ? 50 : 200);
    const pressure = setInterval(() => {
      if (mode === "sales-only") return;
      partial(true);
      partial(false);
    }, 500);
    try {
      burst();
      await delay(1000);
      const loaded = await measurePages(sample, sales);
      console.log("Median client time scheduling 20 requests, ms", median(durations).toFixed(2));
      const remaining = Number(
        (await admin.query("select count(*) from weft.push_queue where connected=$1", [connection]))
          .rows[0].count,
      );
      console.log(
        "Background HTTP counts",
        Object.fromEntries(counts),
        "push jobs remaining",
        remaining,
      );
      if (
        remaining >= 1000 ||
        failures.size ||
        (mode !== "sales-only" && (!counts.has("429") || !counts.has("401")))
      )
        throw new Error("Incomplete load exercise " + [...failures].join(","));
      return loaded;
    } finally {
      clearInterval(timer);
      clearInterval(pressure);
      for (const socket of sockets) socket.destroy();
      await Promise.all(background);
      await admin.query("delete from weft.push_devices where person=$1 and label='Fixture'", [
        owner,
      ]);
      await delay(1100);
    }
  }
}
