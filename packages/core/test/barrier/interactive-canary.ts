// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withDocument, workshopFiles } from "../../../../examples/workshop/package.ts";
import type { assistantFixture } from "../../src/assistant-demo.ts";
import {
  answerConsent,
  createContact,
  createPerson,
  createPrivatePluginPackage,
  encodePrivateTrustConfig,
  type InteractiveAnswer,
  inspectPrivatePluginPackage,
  installPrivatePlugin,
  issueConsent,
  JOBS_ROLE,
  parsePrivateTrustConfig,
  readRoles,
  runInteractiveOperation,
  setPersonRoles,
  setPersonSites,
} from "../../src/index.ts";
import { queueTicket } from "../../src/plugin-runner/index.ts";
import { QUEUE_LIMITS } from "../../src/plugin-runner/launcher-queue.ts";
import { startTargetSupervisor } from "../../src/plugin-runner/supervisor.ts";
import { openFullSession, type TestDatabase, type WebActor } from "../../src/testing.ts";
import type { TestSigners } from "./test-approval.ts";

type Fixture = Awaited<ReturnType<typeof assistantFixture>>;
const PLUGIN = "com.example.workshop";

/** Times are printed for the reader of the run. They never enter the signed report. */
function report(label: string, times: readonly number[]) {
  const sorted = times.map(Math.round).sort((a, b) => a - b);
  const at = (part: number) => sorted[Math.ceil(part * sorted.length) - 1];
  console.log(
    `interactive timing: ${label}: ${sorted.length} answers, median ${at(0.5)} ms, p95 ${at(0.95)} ms, longest ${at(1)} ms`,
  );
}

/** The sample operation through the real host, launcher, broker and container. */
export async function interactiveCanary(
  db: TestDatabase,
  f: Fixture,
  releaseRoot: string,
  store: string,
  { reviewer, publisher }: TestSigners,
) {
  const jobs = db.pool(JOBS_ROLE);
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: createPublicKey(reviewer),
      publishers: { bottega: [createPublicKey(publisher)] },
    }),
  );
  // The bytes of the font do not matter here: only the way of the document does.
  const font = async () => Buffer.from("wOF2");
  const options = { store, trust, checkoutRoot: releaseRoot, font };
  const sample = join(import.meta.dirname, "../../../../examples/workshop");
  const files = withDocument(workshopFiles(sample), sample);
  // A plan of about 180 KB, which no other answer of a plugin may reach.
  const pages = '...Array.from({ length: 60 }, () => ["p", "x".repeat(3000)]),';
  files["plugin.mjs"] = files["plugin.mjs"].replace('["p", intro],', `["p", intro], ${pages}`);
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: f.company,
      files,
      publisherPrivateKey: publisher,
      reviewerPrivateKey: reviewer,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, f.company, trust, "en");
  assert.ok(preview.ok);
  assert.deepEqual(
    await installPrivatePlugin(
      f.business,
      f.company,
      f.web,
      raw,
      preview.preview.consentDigest,
      options,
    ),
    { answer: "installed" },
  );

  // Five people, each on a contact of their own.
  const role = (await readRoles(f.business, f.company, f.web)).find((r) => r.readyKey === "sales");
  assert.ok(role);
  const callers: { actor: WebActor; contact: string }[] = [];
  for (let n = 0; n < 5; n++) {
    const id = await createPerson(
      f.business,
      f.company,
      f.web,
      { name: `Person ${n}`, email: `person${n}@example.test` },
      async () => "fixture",
    );
    await setPersonRoles(f.business, f.company, f.web, id, [role.id]);
    await setPersonSites(f.business, f.company, f.web, id, [f.siteId]);
    const actor: WebActor = {
      kind: "user",
      id,
      credential: { kind: "web", session: await openFullSession(db, id) },
    };
    const contact = await createContact(f.business, f.company, actor, {
      kind: "person",
      name: `Contact ${n}`,
      siteId: f.siteId,
      source: "walk_in",
    });
    callers.push({ actor, contact });
  }
  async function call(
    caller: number,
    signal = new AbortController().signal,
    key: string = randomUUID(),
  ): Promise<{ answer: InteractiveAnswer; ms: number }> {
    const by = callers[caller];
    assert.ok(by);
    const started = performance.now();
    const answer = await runInteractiveOperation(
      f.business,
      jobs,
      f.company,
      by.actor,
      {
        pluginId: PLUGIN,
        contactId: by.contact,
        operation: "workshop.estimate@1",
        input: { width: 60, pieces: 2 },
        key,
        signal,
      },
      options,
    );
    return { answer, ms: performance.now() - started };
  }
  // The operation updates one record, so its versions count the writes.
  const writes = async (contact: string) =>
    (
      await f.admin.query<{ n: number }>(
        "select coalesce(sum(version),0)::int as n from weft.plugin_data where contact_id=$1",
        [contact],
      )
    ).rows[0]?.n;

  // A lost answer, on the real path: one job, one write.
  const key = randomUUID();
  // A runner whose disk stands still answers `busy`, and the page sends the same key again.
  // Only this first call may repeat, and only that answer.
  let first = await call(0, undefined, key);
  for (let again = 1; again <= 3 && first.answer.status === "busy"; again++) {
    console.log(`interactive canary: the first call was busy after ${Math.round(first.ms)} ms`);
    await sleep(2_000);
    first = await call(0, undefined, key);
  }
  assert.deepEqual(first.answer, {
    status: "ok",
    output: { millimetres: 1200 },
  });
  assert.equal(await writes(callers[0]?.contact ?? ""), 1);
  const again = await call(0, undefined, key);
  assert.deepEqual(again.answer, { status: "already_saved" });
  assert.equal(await writes(callers[0]?.contact ?? ""), 1);

  // A personal document crosses the same path, larger than the limit of every other message.
  const reader = callers[0];
  assert.ok(reader);
  const installation = await f.admin.query("select id from weft.plugins where plugin_id=$1", [
    PLUGIN,
  ]);
  const issued = await issueConsent(f.business, f.company, reader.actor, {
    subject: reader.contact,
    plugin: installation.rows[0].id,
    purpose: "archive",
    channel: "link",
    role: "self",
    review: false,
  });
  assert.ok(issued && "token" in issued);
  assert.ok(await answerConsent(f.business, f.company, issued.token, { choice: "yes" }));
  const plan = await runInteractiveOperation(
    f.business,
    jobs,
    f.company,
    reader.actor,
    {
      pluginId: PLUGIN,
      contactId: reader.contact,
      operation: "workshop.plan@1",
      input: { lang: "en", width: 60, pieces: 2 },
      key: randomUUID(),
      signal: new AbortController().signal,
    },
    options,
  );
  assert.equal(plan.status, "ok");
  const frozen = await f.admin.query<{ size: number }>(
    "select octet_length(content) as size from weft.personal_documents where contact=$1",
    [reader.contact],
  );
  assert.ok((frozen.rows[0]?.size ?? 0) > 180_000);

  for (const [together, rounds] of [
    [1, 20],
    [2, 15],
    [5, 10],
  ] as const) {
    const times: number[] = [];
    const slowest: number[] = [];
    for (let round = 0; round < rounds; round++) {
      const answers = await Promise.all(Array.from({ length: together }, (_, n) => call(n)));
      for (const { answer } of answers) assert.equal(answer.status, "ok");
      times.push(...answers.map(({ ms }) => ms));
      slowest.push(Math.max(...answers.map(({ ms }) => ms)));
    }
    report(`${together} together`, times);
    if (together > 1) report(`${together} together, last answer of each round`, slowest);
  }

  // A person who leaves while the call waits: nothing runs or is saved, and the next one goes on.
  const contact = callers[1]?.contact ?? "";
  const before = await writes(contact);
  const page = new AbortController();
  const holder = call(0);
  const left = call(1, page.signal);
  const stays = call(2);
  await sleep(150);
  page.abort();
  assert.deepEqual((await left).answer, { status: "cancelled" });
  assert.equal((await holder).answer.status, "ok");
  assert.equal((await stays).answer.status, "ok");
  assert.equal(await writes(contact), before);

  // Neither kind starves the other on the real launcher.
  const digest = createHash("sha256")
    .update(await readFile(new URL("plugin.mjs", import.meta.url)))
    .digest("hex");
  async function background(n: number): Promise<{ outcome: string; ms: number; turn: number }> {
    const started = performance.now();
    let turn = 0;
    try {
      const supervisor = await startTargetSupervisor({
        releaseRoot,
        artefactStore: store,
        queue: queueTicket("background", f.company, undefined, `com.example.job${n}`),
      });
      turn = performance.now() - started;
      try {
        const outcome = await supervisor.run({
          digest,
          installation: randomUUID(),
          token: randomBytes(32).toString("hex"),
          current: async () => true,
          start: async (emit) => emit({}),
          call: async () => {
            throw new Error("unexpected_call");
          },
        });
        return { outcome, ms: performance.now() - started, turn };
      } finally {
        await supervisor.close();
      }
    } catch (error) {
      return {
        outcome: String((error as { code?: string }).code),
        ms: performance.now() - started,
        turn,
      };
    }
  }
  // Where the time of one call goes: opening a turn with its checks, then one container.
  const parts = [];
  for (let n = 0; n < 8; n++) parts.push(await background(0));
  for (const { outcome } of parts) assert.equal(outcome, "complete");
  report(
    "opening a turn",
    parts.map(({ turn }) => turn),
  );
  report(
    "one empty job in that turn",
    parts.map(({ ms, turn }) => ms - turn),
  );

  /** Keeps `width` calls going until `done` settles. */
  async function flood(
    width: number,
    one: (n: number) => Promise<unknown>,
    done: Promise<unknown>,
  ) {
    let open = true;
    const stop = () => {
      open = false;
    };
    void done.then(stop, stop);
    await Promise.all(
      Array.from({ length: width }, async (_, n) => {
        while (open) await one(n);
      }),
    );
  }
  const waited: number[] = [];
  const people = (async () => {
    await sleep(500);
    for (let n = 0; n < 5; n++) {
      const { answer, ms } = await call(n);
      assert.equal(answer.status, "ok");
      waited.push(ms);
    }
  })();
  await Promise.all([people, flood(QUEUE_LIMITS.background, background, people)]);
  report("one person while background jobs never stop", waited);

  const finished: number[] = [];
  const job = (async () => {
    await sleep(500);
    for (let n = 0; n < 3; n++) {
      const { outcome, ms } = await background(n);
      assert.equal(outcome, "complete");
      finished.push(ms);
    }
  })();
  await Promise.all([job, flood(5, call, job)]);
  report("one background job while five people never stop", finished);

  // More calls of one person than the queue allows get an answer that can be tried again.
  const crowd = await Promise.all(Array.from({ length: 8 }, () => call(3)));
  const states = new Set(crowd.map(({ answer }) => answer.status));
  assert.ok(states.has("ok") && states.has("busy"));
  assert.equal([...states].filter((s) => s !== "ok" && s !== "busy" && s !== "conflict").length, 0);
  console.log("interactive operation, queue and starvation checks verified on the real runner");
}
