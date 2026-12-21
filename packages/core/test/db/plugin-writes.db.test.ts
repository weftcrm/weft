// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import { executeConfirmation, reviewConfirmation } from "../../src/confirmations.ts";
import { asViewer } from "../../src/contacts.ts";
import { performAction } from "../../src/core-actions.ts";
import { undoHistory } from "../../src/history.ts";
import { writeTool } from "../../src/plugin-runner/assistant-write.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
import { requestConfirmation } from "./confirmation-request.ts";

let db: TestDatabase;
let f: Awaited<ReturnType<typeof assistantFixture>>;
beforeAll(async () => {
  db = await createTestDatabase();
  f = await assistantFixture(db);
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
});
it("binds signed writes to the owner toggle, version, history and a single live decision", async () => {
  const {
    createPrivatePluginPackage,
    encodePrivateTrustConfig,
    parsePrivateTrustConfig,
    inspectPrivatePluginPackage,
    installPrivatePlugin,
    pluginToolSettings,
    setPluginWrite,
    setPersonSites,
  } = await import("../../src/index.ts");
  const publisher = generateKeyPairSync("ed25519"),
    reviewer = generateKeyPairSync("ed25519");
  const trust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  const store = await mkdtemp(join(tmpdir(), "read-test-"));

  const keys = join(store, "keys.json");
  await writeFile(
    keys,
    encodePrivateTrustConfig({
      reviewerActive: reviewer.publicKey,
      publishers: { bottega: [publisher.publicKey] },
    }),
  );
  vi.stubEnv("WEFT_PRIVATE_PLUGIN_KEYS", keys);
  vi.stubEnv("WEFT_PLUGIN_ARTEFACT_STORE", store);
  const manifest = {
    ...saluti,
    id: "com.example.bottega",
    publisher: "bottega",
    actions: saluti.actions.map((a) =>
      a.record?.op === "create" || a.record?.op === "update"
        ? {
            ...a,
            risk: a.record.op === "create" ? "internal_write" : "pricing",
            record: { ...a.record, mcp: true },
          }
        : a,
    ),
  };
  const pkg = createPrivatePluginPackage({
    companyId: f.company,
    files: { "manifest.json": JSON.stringify(manifest), "plugin.mjs": "export {};\n" },
    publisherPrivateKey: publisher.privateKey,
    reviewerPrivateKey: reviewer.privateKey,
    reviewMode: "manual",
  });
  const raw = JSON.stringify(pkg);
  const preview = inspectPrivatePluginPackage(raw, f.company, trust, "en");
  if (!preview.ok) throw new Error(JSON.stringify(preview));
  const owner = [f.business, f.company, f.web] as const;
  await setPersonSites(...owner, f.web.id, [f.siteId]);
  try {
    expect(
      await installPrivatePlugin(...owner, raw, preview.preview.consentDigest, { store, trust }),
    ).toMatchObject({ answer: "installed" });

    const settings = await pluginToolSettings(...owner);
    expect(settings.map((s) => s.enabled)).toEqual([false, false]);
    const toggle = async (op: string, on: boolean) => {
      const s = settings.find((v) => v.op === op);
      if (!s) throw new Error("Missing operation");
      await setPluginWrite(...owner, s.installation, s.digest, s.action, on);
    };
    const discover = (actor = f.actor) =>
      asViewer(f.assistant, f.company, actor, async (client) =>
        (await client.query("select * from weft.assistant_private_writes()")).rows.flatMap((row) =>
          writeTool(row),
        ),
      );
    expect(await discover()).toEqual([]);
    await toggle("create", true);
    expect(await discover()).toHaveLength(1);
    await toggle("update", true);
    const tools = await discover();
    const input = (op: string) => {
      const binding = tools.find((t) => t.binding.op === op)?.binding;
      if (!binding) throw new Error("Missing tool");
      const { installation, digest, revision, action } = binding;
      return { installation, digest, revision, action, label: "Demo", value: "First" };
    };
    const create = (actor = f.actor, fields = input("create")) =>
      performAction<{ fact: string }>(f.assistant, {
        companyId: f.company,
        actor,
        via: "mcp",
        action: "core.plugin.record.applied@1",
        target: { kind: "contact", id: f.contact },
        input: fields,
      });
    const read = await fixtureCredential(f.admin, f.company, f.web.id, "read");
    expect(await discover(read.actor)).toEqual([]);
    await expect(create(read.actor)).rejects.toThrow();
    const record = async () =>
      (await f.admin.query("select * from weft.plugin_data where contact_id=$1", [f.contact]))
        .rows[0];
    const undo = (id: string) => undoHistory(...owner, "contact", f.contact, id);
    const last = async () =>
      (
        await f.admin.query(
          "select id from weft.audit_facts where action_id='core.plugin.record.reversed' and outcome='succeeded' order by occurred_at desc limit 1",
        )
      ).rows[0].id;
    const first = await create();
    expect(await record()).toMatchObject({ version: 1 });
    await undo(first.fact);
    expect(await record()).toBeUndefined();
    const restore = await last();
    const occupied = await create();
    await expect(undo(restore)).rejects.toThrow();
    await undo(occupied.fact);
    await undo(restore);
    expect(await record()).toMatchObject({ version: 2 });
    await expect(undo(first.fact)).rejects.toThrow();
    const next = { ...input("update"), expectedVersion: 2, value: "Next" };
    await expect(create(f.actor, next)).rejects.toThrow();
    const request = () =>
      requestConfirmation(f.assistant, f.company, f.actor, {
        action: "core.plugin.record.reviewed",
        target: f.contact,
        input: next,
      });
    await f.admin.query(
      `insert into weft.push_devices(company_id,person,session_id,label,locale,endpoint,p256dh,auth)
 select $1,$2,id,'Phone','en','https://fcm.googleapis.com/example','B'||repeat('a',86),repeat('a',22) from weft_auth.sessions where token=$3`,
      [f.company, f.web.id, f.web.credential.session],
    );
    const expired = await request();
    expect(
      (
        await f.admin.query(
          `select n.in_bell,n.emailed from weft.notifications n join weft.notification_emails e on e.notification=n.id join weft.push_queue q on q.confirmation=n.subject_id where n.subject_id=$1`,
          [expired],
        )
      ).rows,
    ).toEqual([{ in_bell: true, emailed: true }]);
    await f.admin.query("update weft.assistant_confirmations set expires_at=now() where id=$1", [
      expired,
    ]);
    expect((await reviewConfirmation(...owner, expired)).state).toBe("expired");
    const id = await request();
    const pending = await reviewConfirmation(...owner, id);
    if (pending.state !== "pending" || !pending.nonce) throw new Error("No review");
    expect(pending.view.pluginWrite?.value).toBe("Next");
    const decision = {
      nonce: pending.nonce,
      digest: pending.digest,
      decision: "approved" as const,
    };
    const taps = await Promise.allSettled(
      [1, 2].map(() => reviewConfirmation(...owner, id, decision)),
    );
    expect(taps.filter((t) => t.status === "fulfilled")).toHaveLength(1);
    await executeConfirmation(...owner, id);
    expect(await record()).toMatchObject({ value: "Next", version: 3 });
    const fact = (
      await f.admin.query(
        "select id from weft.audit_facts where confirmation=$1 and outcome='succeeded'",
        [id],
      )
    ).rows[0];
    await undo(fact.id);
    expect(await record()).toMatchObject({ value: "First", version: 4 });
    next.expectedVersion = 4;
    const lostSite = await request();
    await setPersonSites(...owner, f.web.id, []);
    expect((await reviewConfirmation(...owner, lostSite)).state).toBe("changed");
    await setPersonSites(...owner, f.web.id, [f.siteId]);
    const lostGrant = await request();
    const grants = await f.admin.query(
      "update weft.role_grants set fields=array_remove(fields,'notes') where resource='contact' and operation='update' and role_id in (select id from weft.roles where ready_key='owner') returning id",
    );
    expect((await reviewConfirmation(...owner, lostGrant)).state).toBe("changed");
    await f.admin.query(
      "update weft.role_grants set fields=array_append(fields,'notes') where id=any($1)",
      [grants.rows.map((r) => r.id)],
    );
    for (const reason of ["disabled", "integrity_failed"] as const) {
      const stale = await request();
      const installation = next.installation;
      await f.admin.query("update weft.plugins set state=$2, integrity_failed=$3 where id=$1", [
        installation,
        "disabled",
        reason === "integrity_failed",
      ]);
      expect(await discover()).toEqual([]);
      await expect(toggle("update", true)).rejects.toThrow();
      await f.admin.query(
        "update weft.plugins set state='enabled', integrity_failed=false where id=$1",
        [installation],
      );
      expect((await pluginToolSettings(...owner)).map((s) => s.enabled)).toEqual([false, false]);
      expect(await discover()).toEqual([]);
      await toggle("create", true);
      await toggle("update", true);
      expect((await reviewConfirmation(...owner, stale)).state).toBe("changed");
      const fresh = (await discover()).find((t) => t.binding.op === "update");
      if (!fresh) throw new Error("Missing update");
      expect(fresh.binding.revision).not.toBe(next.revision);
      next.revision = fresh.binding.revision;
    }
    const revoked = await request();
    await toggle("update", false);
    expect((await reviewConfirmation(...owner, revoked)).state).toBe("changed");
    const lost = await requestConfirmation(f.assistant, f.company, f.actor, {
      action: "core.plugin.record.reviewed",
      target: f.contact,
      input: next,
    }).catch(() => null);
    expect(lost).toBeNull();
  } finally {
    vi.unstubAllEnvs();
    await rm(store, { recursive: true, force: true });
  }
});
