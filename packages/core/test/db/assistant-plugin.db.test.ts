// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import { READ_DEPENDENCIES } from "../../src/grants.ts";
import * as integrity from "../../src/plugin-integrity/index.ts";
import { runAssistantRead } from "../../src/plugin-runner/assistant-read.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { installPlugin } from "../../src/plugins.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";

vi.mock("../../src/plugin-runner/gate.ts", { spy: true });
vi.mock("../../src/plugin-integrity/index.ts", { spy: true });

let db: TestDatabase;
let f: Awaited<ReturnType<typeof assistantFixture>>;
let installation: string;
beforeAll(async () => {
  db = await createTestDatabase();
  f = await assistantFixture(db);
  vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
  await installPlugin(f.business, f.company, f.web, JSON.stringify(saluti));
  installation = (
    await f.admin.query("select id from weft.plugins where plugin_id=$1", [saluti.id])
  ).rows[0].id;
});
afterAll(async () => {
  await db?.drop();
});

type Execute = Parameters<typeof runAssistantRead>[2];
type Broker = Parameters<Execute>[0];
function run(execute: Execute, overrides: Partial<Parameters<typeof runAssistantRead>[1]> = {}) {
  return runAssistantRead(
    f.assistant,
    {
      company: f.company,
      installation,
      plugin: saluti.id,
      publisher: saluti.publisher,
      action: "saluti.greeting.preview",
      version: 1,
      root: randomUUID(),
      input: "{}",
      credential: { kind: "assistant", token: f.token },
      contactFields: ["name", "phone"],
      signal: AbortSignal.timeout(10000),
      ...overrides,
    },
    execute,
  );
}
const reference = (fields = ["name"]) => ({
  resource: "core.contact",
  recordId: f.contact,
  fields,
});
const read = (broker: Broker, fields?: string[]) =>
  broker.call({
    id: "read",
    token: broker.token,
    method: "records.read",
    params: reference(fields),
  });
const denied = { code: "context_denied" };
const withdrawn = { code: "plugin_result_withdrawn" };
const projection = { name: "Demo Contact" };

it("intersects the installed grant, tool fields and live person scope with both credentials", async () => {
  for (const kind of ["access", "key"] as const) {
    const { token } = await fixtureCredential(f.admin, f.company, f.web.id, "read", kind);
    await expect(
      run(
        async (broker) => {
          expect(await read(broker)).toMatchObject({ ok: true, result: projection });
          await expect(read(broker, ["phone"])).rejects.toMatchObject(denied);
          await expect(read(broker, ["name", "phone"])).rejects.toMatchObject(denied);
          return { references: [reference()] };
        },
        { credential: { kind: "assistant", token } },
      ),
    ).resolves.toEqual({ references: [projection] });
  }
  await expect(run((broker) => read(broker), { contactFields: ["phone"] })).rejects.toMatchObject(
    denied,
  );
  await expect(run(async () => ({ references: [reference(["phone"])] }))).rejects.toMatchObject(
    withdrawn,
  );
  const grant = await f.admin.query(`update weft.role_grants set scope='site'
    where role_id=(select id from weft.roles where ready_key='owner')
    and resource='contact' and operation='read' returning id`);
  try {
    await expect(run((broker) => read(broker))).rejects.toMatchObject(denied);
    await f.admin.query(
      "insert into weft.user_sites(company_id,user_id,site_id) values ($1,$2,$3)",
      [f.company, f.web.id, f.siteId],
    );
    await expect(
      run(async (broker) => {
        await read(broker);
        return { scalar: 1 };
      }),
    ).resolves.toEqual({ scalar: 1 });
  } finally {
    await f.admin.query("update weft.role_grants set scope='all' where id=any($1)", [
      grant.rows.map((r) => r.id),
    ]);
    await f.admin.query("delete from weft.user_sites where user_id=$1", [f.web.id]);
  }
});

it("refuses writes, action calls, events and reuse of the invocation capability", async () => {
  let saved: Broker | undefined;
  await run(async (broker) => {
    saved = broker;
    for (const [method, params] of [
      ["records.write", { resource: "core.contact", op: "create", fields: { name: "forbidden" } }],
      [
        "records.write",
        {
          resource: "core.contact",
          op: "update",
          recordId: f.contact,
          fields: { name: "forbidden" },
        },
      ],
      ["actions.call", { ref: "core.plugin.data.create@1", input: {} }],
      ["events.emit", {}],
      ["events.subscribe", {}],
    ]) {
      await expect(
        broker.call({ id: "write", token: broker.token, method, params }),
      ).rejects.toMatchObject({ code: expect.stringMatching(/^(context_denied|protocol)$/) });
    }
    await expect(
      broker.call({ id: "read", token: "other", method: "records.read", params: reference() }),
    ).rejects.toMatchObject(denied);
    expect(await read(broker)).toMatchObject({ result: projection });
    return { scalar: 0 };
  });
  if (!saved) throw new Error("Missing broker");
  await expect(read(saved)).rejects.toMatchObject(denied);
});

it("withdraws every shape after a share loss even when the owner remains authorized", async () => {
  for (const output of [{ scalar: 1 }, { plugin_text: "one" }, { references: [reference()] }]) {
    const id = randomUUID();
    await f.admin.query(
      "insert into weft.record_shares(company_id,id,resource,record_id,user_id) values ($1,$2,'contact',$3,$4)",
      [f.company, id, f.contact, f.web.id],
    );
    await expect(
      run(async (broker) => {
        await read(broker);
        await f.admin.query("delete from weft.record_shares where id=$1", [id]);
        await expect(read(broker)).rejects.toMatchObject(denied);
        return output;
      }),
    ).rejects.toMatchObject(withdrawn);
    await expect(
      run(async (broker) => {
        await read(broker);
        return { scalar: 1 };
      }),
    ).resolves.toEqual({ scalar: 1 });
  }
});

it("drops derived output if a second role loses the only name grant", async () => {
  const { admin, company, web } = f;
  const role = randomUUID();
  await admin.query("insert into weft.roles(company_id,id,name) values ($1,$2,'Names')", [
    company,
    role,
  ]);
  const original = (
    await admin.query(`select id,fields from weft.role_grants
    where role_id=(select id from weft.roles where ready_key='owner')
    and resource='contact' and operation='read'`)
  ).rows[0];
  try {
    await admin.query("update weft.role_grants set fields='{phone}' where id=$1", [original.id]);
    await admin.query(
      `insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
      values ($1,$2,'contact','read','{name}','all')`,
      [company, role],
    );
    for (const result of [{ scalar: 1 }, { plugin_text: "one" }]) {
      await admin.query(
        "insert into weft.user_roles(company_id,user_id,role_id) values ($1,$2,$3)",
        [company, web.id, role],
      );
      await expect(
        run(async (broker) => {
          expect(await read(broker)).toMatchObject({ result: projection });
          await admin.query("delete from weft.user_roles where role_id=$1", [role]);
          return result;
        }),
      ).rejects.toMatchObject(withdrawn);
      // A fresh context still passes assistant enrollment via the owner
      // role, but the remaining phone grant cannot authorize the name.
      await expect(
        run(async (broker) => {
          await expect(read(broker)).rejects.toMatchObject(denied);
          return { scalar: 0 };
        }),
      ).resolves.toEqual({ scalar: 0 });
    }
  } finally {
    await admin.query("delete from weft.user_roles where role_id=$1", [role]);
    await admin.query("delete from weft.roles where id=$1", [role]);
    await admin.query("update weft.role_grants set fields=$2 where id=$1", [
      original.id,
      original.fields,
    ]);
  }
});

it("checks revocation, release, version, barrier, enablement and deadline after the last read", async () => {
  const grant = await fixtureCredential(f.admin, f.company, f.web.id);
  await expect(
    run(
      async (broker) => {
        await read(broker);
        await f.admin.query(
          "update weft.assistant_connections set state='revoked',revoked_at=now() where id=$1",
          [grant.connection],
        );
        return { scalar: 1 };
      },
      { credential: { kind: "assistant", token: grant.token } },
    ),
  ).rejects.toMatchObject(withdrawn);

  const abort = new AbortController();
  await expect(
    run(
      async (broker) => {
        await read(broker);
        abort.abort();
        return { scalar: 1 };
      },
      { signal: abort.signal },
    ),
  ).rejects.toMatchObject(withdrawn);
  await expect(
    run(async (broker) => {
      await read(broker);
      vi.mocked(gate.targetBarrierStatus).mockResolvedValueOnce("barrier_report_stale");
      return { plugin_text: "one" };
    }),
  ).rejects.toMatchObject(withdrawn);
  await expect(
    run(async (broker) => {
      await read(broker);
      const release = integrity.officialPlugin(saluti.id);
      if (!release) throw new Error("Missing release");
      vi.mocked(integrity.officialPlugin).mockReturnValueOnce({
        ...release,
        digest: "f".repeat(64),
      });
      return { scalar: 1 };
    }),
  ).rejects.toMatchObject(withdrawn);
  const installed = (
    await f.admin.query("select manifest from weft.plugins where id=$1", [installation])
  ).rows[0].manifest;
  for (const change of [
    "state='disabled'",
    "manifest=jsonb_set(manifest,'{actions,0,version}','2')",
  ]) {
    try {
      await expect(
        run(async (broker) => {
          await read(broker);
          await f.admin.query(`update weft.plugins set ${change} where id=$1`, [installation]);
          return { scalar: 1 };
        }),
      ).rejects.toMatchObject(withdrawn);
    } finally {
      await f.admin.query("update weft.plugins set state='enabled',manifest=$2 where id=$1", [
        installation,
        installed,
      ]);
    }
  }
});

it("projects references again and never returns a partial or oversized result", async () => {
  await expect(
    run(async (broker) => {
      await read(broker);
      await f.admin.query("update weft.contacts set name='Changed' where id=$1", [f.contact]);
      return { references: [reference()] };
    }),
  ).resolves.toEqual({ references: [{ name: "Changed" }] });
  await expect(
    run(async () => ({
      references: [reference(), { ...reference(), recordId: randomUUID() }],
      scalar: 1,
    })),
  ).rejects.toMatchObject(withdrawn);
  await expect(run(async () => ({ plugin_text: "è".repeat(1025) }))).rejects.toMatchObject(
    withdrawn,
  );
});

it("covers policy and procedural read dependencies and checks statement triggers", async () => {
  // PostgreSQL records policy expressions but has no dependency edges for
  // PL/pgSQL bodies. Follow schema-qualified calls through every overload.
  const actual = await f.admin.query<{ dependency: string }>(String.raw`
with recursive roots as (
  select coalesce(qual,'') || ' ' || coalesce(with_check,'') body from pg_policies where schemaname like 'weft%'
  union select prosrc from pg_proc where pronamespace::regnamespace::text like 'weft%' and proname ~ '(_allowed|_for)$'
  union select prosrc from pg_proc where pronamespace::regnamespace::text like 'weft%' and proname in ('assistant_plugin_read','assistant_usable','check_assistant','plugin_context_rights','grant_covers','visible_fields','record_scope')
), bodies as (
 select body from roots union
 select p.prosrc from bodies b cross join lateral regexp_matches(b.body,'(weft\w*)\.(\w+)\s*\(','g') m
 join pg_proc p on p.proname=m[2] and p.pronamespace::regnamespace::text=m[1]
)
select distinct m[1]||'.'||m[2] as dependency from bodies b
cross join lateral regexp_matches(b.body,'(weft\w*)\.(\w+)','g') m
join pg_class c on c.relname=m[2] and c.relnamespace::regnamespace::text=m[1]
order by 1
  `);
  expect(actual.rows.map((r) => r.dependency).sort()).toEqual(
    Object.values(READ_DEPENDENCIES).flat().sort(),
  );
  const triggers = await f.admin.query<{ name: string; events: number }>(`
    select tgrelid::regclass::text as name,bit_or(tgtype::integer) as events from pg_trigger
    where tgfoid='weft.advance_grants()'::regprocedure and tgenabled='O'
    group by tgrelid`);
  expect(Object.fromEntries(triggers.rows.map((r) => [r.name, r.events]))).toEqual(
    Object.fromEntries([
      ...READ_DEPENDENCIES.grants.map((name) => [name, 4 | 8 | 16]),
      ...READ_DEPENDENCIES.scope.map((name) => [name, 8 | 16]),
      ...READ_DEPENDENCIES.switch.map((name) => [name, 16]),
    ]),
  );
});

it("advances once per grant statement and leaves unrelated changes alone", async () => {
  const { admin, company, web, siteId, contact } = f;
  const generation = async () =>
    BigInt(
      (await admin.query("select grant_generation from weft.companies where id=$1", [company]))
        .rows[0].grant_generation,
    );
  async function change(sql: string, args: string[] = [], delta = 1n) {
    const before = await generation();
    await admin.query(sql, args);
    expect(await generation(), sql).toBe(before + delta);
  }
  await admin.query("begin");
  try {
    await change("update weft.roles set assistants_allowed=not assistants_allowed");
    await change("update weft.role_grants set fields=fields");
    await change("update weft.user_roles set role_id=role_id");
    await change("insert into weft.user_sites(company_id,user_id,site_id) values ($1,$2,$3)", [
      company,
      web.id,
      siteId,
    ]);
    await change(
      "insert into weft.record_shares(company_id,resource,record_id,user_id) values ($1,'contact',$2,$3)",
      [company, contact, web.id],
    );
    await change("delete from weft.record_shares");
    await change("delete from weft.record_shares", [], 0n);
    await change("update weft.plugins set state='disabled'");
    await change(
      "update weft_meta.resources set own_within_sites=not own_within_sites where resource='contact'",
    );
    await change("update weft_meta.resource_fields set field=field where resource='contact'");
    await change("update weft.companies set assistants_enabled=false");
    await change("update weft.companies set name=name", [], 0n);
    await change("update weft.contacts set name='Ordinary edit'", [], 0n);
    const site = randomUUID();
    await change(
      "insert into weft.sites(company_id,id,name) values ($1,$2,'Second')",
      [company, site],
      0n,
    );
    await change("update weft.contacts set site_id=$2 where id=$1", [contact, site]);
    await change("update weft_auth.users set deactivated_at=now() where id=$1", [web.id]);
  } finally {
    await admin.query("rollback");
  }
});
