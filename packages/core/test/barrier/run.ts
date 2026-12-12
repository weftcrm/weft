// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { asViewer } from "../../src/contacts.ts";
import {
  BUSINESS_ROLE,
  changePlugin,
  createContact,
  createOwner,
  createSite,
  installPlugin,
  issueInstallCode,
  issuePluginContext,
  JOBS_ROLE,
  type PluginContextTarget,
  RUNTIME_ROLE,
  releasePluginContext,
  withCompany,
} from "../../src/index.ts";
import { startEngineeringPluginRunner } from "../../src/plugin-runner/index.ts";
import { docker, GROUP } from "../../src/plugin-runner/linux.ts";
import { startEngineeringSupervisor } from "../../src/plugin-runner/supervisor.ts";
import { createTestDatabase, openFullSession } from "../../src/testing.ts";

const image = process.argv[2];
const report = process.argv[3];
if (!image || !report) throw new Error("Supply a local runtime image ID and report path");
const results: Record<string, string> = {};
const store = await mkdtemp("/run/weft-barrier-suite-");
const artefact = await readFile(new URL("plugin.mjs", import.meta.url));
const digest = createHash("sha256").update(artefact).digest("hex");
await writeFile(join(store, `${digest}.mjs`), artefact);
const config = { mode: "ci", artefactStore: store, image } as const;

function expect(label: string, actual: string, wanted: string) {
  results[label] = actual;
  assert.equal(actual, wanted, label);
}

async function counter(file: string, key: string): Promise<number> {
  const contents = await readFile(join(GROUP, file), "utf8");
  const line = contents.split("\n").find((value) => value.startsWith(`${key} `));
  assert.ok(line, key);
  return Number(line.split(" ")[1]);
}

try {
  await assert.rejects(
    () => startEngineeringSupervisor({ ...config, limits: { totalTasks: 127 } }),
    { code: "barrier_unavailable" },
  );
  results.mismatched_kernel_limit = "barrier_unavailable";
  const supervisor = await startEngineeringSupervisor(config);
  const local = createServer((socket) => socket.end());
  const pending: Promise<string>[] = [];
  let live = true;
  function run(
    input: object,
    options?: { readonly installation?: string; readonly digest?: string },
  ) {
    const operation = supervisor.run({
      token: randomBytes(32).toString("hex"),
      installation: options?.installation ?? randomUUID(),
      digest: options?.digest ?? digest,
      async current() {
        return live;
      },
      async start(emit) {
        emit(input);
      },
      async call(call, signal) {
        if (call.id === "slow") await sleep(2_000, undefined, { signal });
        return { id: call.id, ok: true, result: null };
      },
    });
    pending.push(operation);
    return operation;
  }
  try {
    expect("frame_65536_bytes", await run({ probe: "frame", bytes: 65_536 }), "complete");
    expect("frame_65537_bytes", await run({ probe: "frame", bytes: 65_537 }), "size");
    expect("sixteen_requests", await run({ probe: "flood", count: 16 }), "complete");
    expect("seventeenth_request", await run({ probe: "flood", count: 17 }), "rate");
    expect("slow_dispatch", await run({ probe: "slow" }), "timeout");
    expect("wrong_token", await run({ probe: "token" }), "context_denied");

    const canary = join(store, "host-canary");
    await writeFile(canary, "fictional barrier fixture");
    expect("artefact_and_filesystem", await run({ probe: "filesystem", canary }), "complete");
    assert.equal(await readFile(canary, "utf8"), "fictional barrier fixture");
    await writeFile(join(store, `${"0".repeat(64)}.mjs`), artefact);
    expect(
      "artefact_digest_mismatch",
      await run({}, { digest: "0".repeat(64) }),
      "invalid_artefact",
    );

    const host = await docker([
      "network",
      "inspect",
      "bridge",
      "--format",
      "{{(index .IPAM.Config 0).Gateway}}",
    ]);
    assert.match(host, /^\d{1,3}(\.\d{1,3}){3}$/);
    await new Promise<void>((resolve, reject) => {
      local.on("error", reject);
      local.listen(0, host, resolve);
    });
    const address = local.address();
    assert.ok(address && typeof address !== "string");
    const { port } = address;
    await docker([
      "run",
      "--rm",
      "--network",
      "bridge",
      "--entrypoint",
      "/usr/local/bin/node",
      image,
      "-e",
      "const s=require('node:net').connect(+process.argv[2],process.argv[1]); s.on('connect',()=>s.end());",
      host,
      String(port),
    ]);
    results.bridge_control = "connected";
    expect("network_none", await run({ probe: "network", host, port }), "complete");

    const oom = await counter("memory.events", "oom_kill");
    const memoryStops = new Set(["memory_limit", "plugin_killed"]);
    assert.ok(memoryStops.has(await run({ probe: "memory" })));
    assert.ok((await counter("memory.events", "oom_kill")) > oom);
    results.memory_128_mib = "oom_kill";
    const aggregateOom = await counter("memory.events", "oom_kill");
    const memory = await Promise.all(
      Array.from({ length: 3 }, () => run({ probe: "aggregate-memory" })),
    );
    assert.ok(memory.some((result) => memoryStops.has(result)));
    assert.ok(memory.includes("complete"));
    assert.ok(memory.every((result) => result === "complete" || memoryStops.has(result)));
    assert.ok((await counter("memory.events", "oom_kill")) > aggregateOom);
    results.aggregate_memory = "oom_kill";
    const pids = await counter("pids.events", "max");
    expect("pid_64_limit", await run({ probe: "pids" }), "complete");
    assert.ok((await counter("pids.events", "max")) > pids);
    results.pids_kernel = "limit_hit";
    const aggregatePids = await counter("pids.events", "max");
    assert.deepEqual(
      await Promise.all(Array.from({ length: 3 }, () => run({ probe: "aggregate-pids" }))),
      ["complete", "complete", "complete"],
    );
    assert.ok((await counter("pids.events", "max")) > aggregatePids);
    results.aggregate_pids = "limit_hit";

    expect("detached_child_on_exit", await run({ probe: "descendant" }), "complete");
    expect(
      "detached_child_on_crash",
      await run({ probe: "descendant", crash: true }),
      "plugin_exited",
    );
    assert.ok(!(await readdir(GROUP)).some((entry) => entry.endsWith(".scope")));
    results.descendant_cleanup = "empty_cgroup";

    const throttled = await counter("cpu.stat", "nr_throttled");
    const installation = randomUUID();
    const first = run({ probe: "cpu" }, { installation });
    expect("one_process_per_installation", await run({}, { installation }), "busy");
    const cpus = [first, run({ probe: "cpu" }), run({ probe: "cpu" }), run({ probe: "cpu" })];
    expect("fifth_plugin", await run({}), "busy");
    for (const [index, result] of (await Promise.all(cpus)).entries()) {
      expect(`cpu_soft_limit_${index + 1}`, result, "cpu_limit");
    }
    assert.ok((await counter("cpu.stat", "nr_throttled")) > throttled);
    results.aggregate_cpu = "throttled";

    const revoked = run({ probe: "idle" });
    await sleep(500);
    live = false;
    expect("revoked_work", await revoked, "context_denied");
  } finally {
    local.close();
    await supervisor.close();
    await Promise.all(pending);
  }

  const db = await createTestDatabase();
  try {
    const company = randomUUID();
    const otherCompany = randomUUID();
    const runtime = db.pool(RUNTIME_ROLE);
    const business = db.pool(BUSINESS_ROLE);
    const jobs = db.pool(JOBS_ROLE);
    const admin = await db.connect("admin");
    await admin.query("drop index weft.companies_one_company");
    await admin.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      otherCompany,
    ]);
    await withCompany(runtime, company, (client) =>
      client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
        company,
      ]),
    );
    const code = await issueInstallCode(runtime, company);
    const person = await createOwner(
      runtime,
      company,
      {
        code,
        name: "Marco",
        email: "marco@example.test",
      },
      async () => "hash-of-the-fixture-password",
    );
    const owner = { kind: "user", id: person, session: await openFullSession(db, person) } as const;
    const siteId = await createSite(business, company, owner, "Milano");
    async function createFact() {
      const contact = await createContact(business, company, owner, {
        name: "Anna Bianchi",
        kind: "person",
        siteId,
      });
      const { rows } = await admin.query<{ id: string }>(
        "select id from weft.audit_facts where target_id = $1 and action_id = 'core.contact.created'",
        [contact],
      );
      assert.equal(rows.length, 1);
      const [row] = rows;
      assert.ok(row);
      return { fact: row.id, contact };
    }
    const oldFact = await createFact();
    const plugin = {
      ...saluti,
      data: {
        ...saluti.data,
        grants: [
          ...saluti.data.grants,
          { resource: "saluti.greeting", op: "create", fields: ["record_key", "label", "value"] },
        ],
      },
    };
    assert.deepEqual(await installPlugin(business, company, owner, JSON.stringify(plugin)), {
      answer: "installed",
    });
    const otherPlugin = {
      ...saluti,
      id: "com.example.other",
      data: {
        ...saluti.data,
        adds: { recordTypes: ["other.greeting"] },
        search: ["other.greeting"],
      },
    };
    assert.deepEqual(await installPlugin(business, company, owner, JSON.stringify(otherPlugin)), {
      answer: "installed",
    });
    await asViewer(business, company, owner, async (client) => {
      const { rows } = await client.query(
        "select weft.plugin_data_put($1, 'other.greeting', 'host-canary', 'Example label', 'null') as answer",
        [otherPlugin.id],
      );
      assert.deepEqual(rows, [{ answer: "saved" }]);
    });
    const { fact, contact } = await createFact();
    const runner = await startEngineeringPluginRunner(
      {
        ...config,
        artefacts: {
          [plugin.id]: { digest, publisher: plugin.publisher, version: plugin.version },
        },
      },
      { business, jobs },
    );
    try {
      assert.deepEqual(await runner.dispatchFact(company, oldFact.fact), []);
      results.older_fact = "denied";
      assert.deepEqual(await runner.dispatchFact(otherCompany, fact), []);
      results.cross_tenant = "denied";
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await runner.dispatchFact(company, fact), [
          { plugin: plugin.id, outcome: "complete" },
        ]);
      }
      const { rows } = await admin.query(
        "select outcome from weft.audit_facts where action_id = 'core.plugin.data.created'",
      );
      assert.deepEqual(rows, [{ outcome: "succeeded" }]);
      results.cross_plugin = "denied";
      results.event_person_read = "denied";
      results.missing_idempotency_key = "idempotency_required";
      results.write_retry_and_event_replay = "one_record_one_fact";
      const target: PluginContextTarget = {
        companyId: company,
        actor: owner,
        pluginId: plugin.id,
        operation: "core.contact.read@1",
        targetId: contact,
      };
      const token = await issuePluginContext(business, target);
      assert.ok(token);
      try {
        expect("person_projection", await runner.runContact(target, token), "complete");
        expect(
          "person_cross_tenant",
          await runner.runContact({ ...target, companyId: otherCompany }, token),
          "context_denied",
        );
      } finally {
        await releasePluginContext(business, target, token);
      }
      assert.deepEqual(await changePlugin(business, company, owner, "disable", plugin.id), {
        answer: "disabled",
      });
      assert.deepEqual(await runner.dispatchFact(company, fact), []);
      results.disabled_replay = "denied";
    } finally {
      await runner.close();
    }
  } finally {
    await db.drop();
  }
} finally {
  await writeFile(report, `${JSON.stringify(results, null, 2)}\n`);
  await rm(store, { recursive: true, force: true });
}
