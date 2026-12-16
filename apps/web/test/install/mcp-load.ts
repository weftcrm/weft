// SPDX-License-Identifier: AGPL-3.0-only
// Run only with a disposable installation and no other benchmark on the host.
import { randomBytes, randomUUID } from "node:crypto";
import { Agent, get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { connect, type TLSSocket } from "node:tls";
import type pg from "pg";

const invalid = () => "wfa_" + randomBytes(32).toString("base64url");
const p95 = (xs: number[]) => xs.sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1] ?? Infinity;

export async function load(
  admin: pg.Client,
  base: string,
  company: string,
  owner: string,
  cookie: string,
  connection: string,
  salesWrite?: () => Promise<boolean>,
) {
  // Keep the foreground connections separate from the burst client's
  // socket pool. Pair each loaded interval with its own warm baseline.
  const pages = new Agent({ keepAlive: true, maxSockets: 2 });
  const paths = ["/sign-in", "/contacts"];
  const rounds = salesWrite ? 5 : 1;
  const samples = [];
  try {
    for (let i = 0; i < rounds; i++) samples.push(await measure());
  } finally {
    pages.destroy();
  }
  const median = (values: number[]) =>
    values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Infinity;
  let failed = false;
  for (const [i, path] of paths.entries()) {
    const baseline = median(samples.map((s) => s.baseline[i] ?? Infinity));
    const stressed = median(samples.map((s) => s.stressed[i] ?? Infinity));
    console.log(
      path,
      "median p95 ms, baseline and loaded",
      baseline.toFixed(2),
      stressed.toFixed(2),
    );
    if (stressed > 1.2 * baseline) failed = true;
  }
  if (failed) throw new Error("Page p95 grew by more than 20%");

  async function measure() {
    const { hostname, port } = new URL(base);
    const sockets = new Set<TLSSocket>();
    const background = new Set<Promise<void>>();
    const failures = new Set<string>();
    const counts = new Map<string, number>();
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
    const burst = () => {
      for (let i = 0; i < 4; i++) {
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
    };
    await sample(40);
    const baseline = await sample(200);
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
    const timer = setInterval(burst, 200);
    const pressure = setInterval(() => {
      partial(true);
      partial(false);
    }, 500);
    try {
      burst();
      await delay(1000);
      // Share the edge admission budget with invalid traffic. Only count
      // completed writes during the timed window, and respect the person cap.
      let writes = 0;
      let sampling = true;
      async function salesPressure() {
        if (!salesWrite) return;
        for (let i = 0; sampling && i < 24 && writes < 10 / rounds; i++) {
          if (await salesWrite()) writes++;
          await delay(320);
        }
      }
      const [stressed] = await Promise.all([
        sample(200).finally(() => {
          sampling = false;
        }),
        salesPressure(),
      ]);
      if (salesWrite) {
        console.log("Completed Sales writes", writes);
        if (!writes) throw new Error("No Sales writes under load");
      }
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
      for (const [i, path] of paths.entries())
        console.log(
          path,
          "p95 ms, baseline and loaded",
          baseline[i]?.toFixed(2),
          stressed[i]?.toFixed(2),
        );
      if (remaining >= 1000 || failures.size || !counts.has("429") || !counts.has("401"))
        throw new Error("Incomplete load exercise " + [...failures].join(","));
      return { baseline, stressed };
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
