// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import saluti from "@weft/plugin-saluti/manifest.json" with { type: "json" };
import type pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import { withCompany } from "../../src/context.ts";
import { proveCredential } from "../../src/credentials.ts";
import { READ_DEPENDENCIES } from "../../src/grants.ts";
import * as integrity from "../../src/plugin-integrity/index.ts";
import { approvalPath } from "../../src/plugin-runner/artefact-store.ts";
import { runAssistantRead } from "../../src/plugin-runner/assistant-read.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { approvedCode } from "../../src/plugin-runner/launcher-approval.ts";
import { pluginMcpTools } from "../../src/plugin-runner/mcp-tools.ts";
import * as supervisor from "../../src/plugin-runner/supervisor.ts";
import { installOfficialPlugin, installPlugin } from "../../src/plugins.ts";
import { createTestDatabase, type TestDatabase } from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";

vi.mock("../../src/plugin-runner/gate.ts", { spy: true });
vi.mock("../../src/plugin-integrity/index.ts", { spy: true });
vi.mock("../../src/plugin-runner/supervisor.ts", { spy: true });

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
const mcp = {
  description: "List visible greeting labels.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  read: [{ resource: "saluti.greeting", fields: ["label"] }],
  outputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["references"],
    properties: {
      references: {
        type: "array",
        maxItems: 16,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "label"],
          properties: {
            id: { type: "string", maxLength: 36 },
            label: { type: "string", maxLength: 256 },
          },
        },
      },
    },
  },
} as const;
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
  await f.admin.query("delete from weft.user_sites where user_id=$1", [f.web.id]);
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
  union select prosrc from pg_proc where pronamespace::regnamespace::text like 'weft%' and proname in ('assistant_plugin_read','assistant_plugin_installation','assistant_plugin_sales_rows','assistant_private_reads','assistant_private_rows','assistant_usable','check_assistant','plugin_context_rights','grant_covers','visible_fields','record_scope')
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

it("lists and reprojects only the installed Sales card fields under live assistant grants", async () => {
  const {
    addQuoteLine,
    createOrder,
    createPriceList,
    createDeal,
    createProduct,
    createQuote,
    createVariant,
    installOfficialPlugin,
    listPrices,
    readOrder,
    reviseOrder,
    selectRegime,
    setPrice,
    VENDITE_ID,
  } = await import("../../src/index.ts");
  const { business, company, web, admin, contact, runtime } = f;
  const viewer = [business, company, web] as const;
  for (const id of ["com.weft.tax-it", VENDITE_ID]) {
    expect(await installOfficialPlugin(...viewer, id)).toEqual({ answer: "installed" });
  }
  await selectRegime(...viewer, "it");
  const product = await createProduct(...viewer, "Item");
  const deal = await createDeal(...viewer, contact, "Visible deal");
  const variant = await createVariant(...viewer, product, "Blue");
  const prices = await createPriceList(...viewer, "Price list", "EUR", false);
  await setPrice(...viewer, prices, variant, 1000n);
  const price = (await listPrices(...viewer)).find(({ variantId }) => variantId === variant);
  if (!price) throw new Error("Missing price");
  const quote = await createQuote(...viewer, contact, "Visible quote");
  const line = {
    kind: "vendite.product",
    priceId: price.id,
    body: "Line",
    quantity: 1,
    category: "standard",
  };
  await addQuoteLine(...viewer, quote, line);
  const files = await mkdtemp(join(tmpdir(), "weft-assistant-sales-"));
  try {
    async function* upload() {
      yield Buffer.from(
        '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
      );
    }
    await acceptQuoteFixture(
      runtime,
      ...viewer,
      quote,
      upload(),
      "multipart/form-data; boundary=sheet",
      files,
      null,
    );
  } finally {
    await rm(files, { recursive: true, force: true });
  }
  const first = await createOrder(...viewer, quote);
  const latest = await reviseOrder(...viewer, quote, first, line);
  const number = (await readOrder(...viewer, quote))?.number;
  const installed = (
    await admin.query("select id from weft.plugins where plugin_id=$1", [VENDITE_ID])
  ).rows[0].id;
  const release = integrity.officialPlugin(VENDITE_ID);
  if (!release) throw new Error("Missing Sales package");
  const checked = await integrity.copyOfficialPlugin(release);
  if (checked.answer !== "verified") throw new Error("Invalid Sales package");
  const scoped = JSON.parse(JSON.stringify(checked.manifest));
  scoped.actions.find(
    ({ id }: { id: string }) => id === "sales.quotes.list",
  ).mcp.inputSchema.properties.limit.scope = true;
  expect(await installPlugin(...viewer, JSON.stringify(scoped))).toMatchObject({
    answer: "manifest",
    refusal: { ok: false },
  });
  const { token } = await fixtureCredential(admin, company, web.id, "read", "key");
  const twoArgTransaction = <T>(work: (client: pg.PoolClient, person: string) => Promise<T>) =>
    withCompany(f.assistant, company, async (client) =>
      work(client, await proveCredential(client, { kind: "assistant", token })),
    );
  const list = (broker: Broker) =>
    broker.call({ id: "list", token: broker.token, method: "records.list", params: {} });
  for (const [action, expected] of [
    ["sales.products.list", { id: product, name: "Item" }],
    ["sales.deals.list", { id: deal, title: "Visible deal" }],
    [
      "sales.quotes.list",
      { id: quote, contact_id: contact, title: "Visible quote", status: "accepted" },
    ],
    [
      "sales.orders.list",
      {
        id: latest,
        quote_id: quote,
        contact_id: contact,
        title: "Visible quote",
        number,
        revision: 2,
      },
    ],
  ] as const) {
    const card = checked.manifest.actions.find(({ id }) => id === action)?.mcp;
    if (!card) throw new Error("Missing Sales tool card");
    const invoke = (execute: Execute) =>
      runAssistantRead(
        f.assistant,
        {
          company: f.company,
          installation: installed,
          plugin: VENDITE_ID,
          publisher: "weft",
          action,
          version: 1,
          root: randomUUID(),
          input: "{}",
          list: { limit: 1, card },
          contactFields: [],
          credential: { kind: "assistant", token },
          signal: AbortSignal.timeout(10000),
        },
        execute,
        twoArgTransaction,
      );
    await expect(
      invoke(async (broker) => {
        expect(broker.releaseDigest).toBe(release.digest);
        expect(broker.bundleDigest).toBe(checked.digest);
        expect(broker.bundleDigest).not.toBe(broker.releaseDigest);
        expect(await list(broker)).toEqual({ id: "list", ok: true, result: [expected] });
        await expect(
          broker.call({
            id: "write",
            token: broker.token,
            method: "actions.call",
            params: { ref: `${action}@1`, input: {} },
          }),
        ).rejects.toMatchObject(denied);
        return { references: [expected.id] };
      }),
    ).resolves.toEqual({ references: [expected] });
    await expect(
      invoke(async (broker) => {
        await list(broker);
        return { references: [randomUUID()] };
      }),
    ).rejects.toMatchObject(withdrawn);
    await expect(
      invoke(async (broker) => {
        await list(broker);
        return { references: [expected.id], scalar: 1 };
      }),
    ).rejects.toMatchObject(withdrawn);
    await expect(
      invoke(async (broker) => {
        await list(broker);
        await admin.query(
          "update weft.role_grants set fields=fields where resource='quote' and operation='read'",
        );
        return { references: [expected.id] };
      }),
    ).rejects.toMatchObject(withdrawn);
  }
});

it("requires a separate owner decision per private read, filters subjects and revokes in flight", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const {
    changePlugin,
    createPrivatePluginPackage,
    encodePrivateTrustConfig,
    parsePrivateTrustConfig,
    inspectPrivatePluginPackage,
    installPrivatePlugin,
    pluginReadSettings,
    setPluginRead,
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
  const manifest = {
    ...saluti,
    id: "com.example.bottega",
    publisher: "bottega",
    actions: saluti.actions.map((a) => (a.id !== "saluti.greeting.preview" ? a : { ...a, mcp })),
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
  try {
    expect(
      await installPrivatePlugin(...owner, raw, preview.preview.consentDigest, { store, trust }),
    ).toMatchObject({ answer: "installed" });
    const [setting] = await pluginReadSettings(...owner);
    if (!setting) throw new Error("Missing read setting");
    expect(setting.enabled).toBe(false);
    const { action, installation, digest } = setting;
    const toggle = (enabled: boolean) =>
      setPluginRead(...owner, installation, digest, action, enabled);
    const { token } = await fixtureCredential(f.admin, f.company, f.web.id, "read", "key");
    const discover = () =>
      withCompany(f.assistant, f.company, async (client) => {
        await proveCredential(client, { kind: "assistant", token });
        return (await client.query("select * from weft.assistant_private_reads()")).rows;
      });
    expect(await discover()).toEqual([]);
    await expect(
      setPluginRead(...owner, installation, "0".repeat(64), action, true),
    ).rejects.toThrow();
    await toggle(true);
    const [row] = await discover();
    expect(row.action).toBe(action);
    await setPersonSites(f.business, f.company, f.web, f.web.id, [f.siteId]);
    const visible = randomUUID(),
      hidden = randomUUID();
    for (const id of [visible, hidden]) {
      await f.admin.query(
        "insert into weft.plugin_data(company_id,id,plugin,contact_id,resource,record_key,label,value) values($1,$2,$3,$4,'saluti.greeting',$2::uuid::text,'Example','{}')",
        [f.company, id, installation, f.contact],
      );
    }
    await f.admin.query(
      "insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted) values($1,'plugin',$2,$3,'unknown','unknown',true)",
      [f.company, hidden, f.contact],
    );
    const invoke = (revoke: boolean) =>
      run(
        async (broker) => {
          const reply = await broker.call({
            id: "list",
            token: broker.token,
            method: "records.list",
            params: {},
          });
          expect(reply).toMatchObject({ ok: true, result: [{ id: visible, label: "Example" }] });
          if (revoke) await toggle(false);
          return { references: [visible] };
        },
        {
          installation,
          plugin: manifest.id,
          publisher: manifest.publisher,
          action,
          credential: { kind: "assistant", token },
          contactFields: [],
          list: { limit: 16, card: mcp },
          privateRelease: async () => ({
            digest,
            bundleDigest: row.code_digest,
            manifest: JSON.stringify(row.manifest),
          }),
        },
      );
    await expect(invoke(false)).resolves.toEqual({
      references: [{ id: visible, label: "Example" }],
    });
    await expect(invoke(true)).rejects.toMatchObject(withdrawn);
    expect(await discover()).toEqual([]);
    expect(
      (
        await f.admin.query(
          "select action_id from weft.audit_facts where target_id=$1 and action_id like 'core.plugin.read_%' and actor_name=$2",
          [installation, f.web.id],
        )
      ).rows,
    ).toHaveLength(2);
    await toggle(true);
    expect(await changePlugin(...owner, "disable", manifest.id)).toEqual({ answer: "disabled" });
    expect(await discover()).toEqual([]);
    expect((await pluginReadSettings(...owner))[0]?.enabled).toBe(true);
    expect(await changePlugin(...owner, "uninstall", manifest.id)).toEqual({
      answer: "uninstalled",
    });
    expect(
      (
        await f.admin.query(
          "select assistant_reads from weft.private_plugin_packages where plugin=$1",
          [installation],
        )
      ).rows[0].assistant_reads,
    ).toEqual([]);
    expect(await pluginReadSettings(...owner)).toEqual([]);
    await expect(toggle(true)).rejects.toThrow();
    expect(
      await installPrivatePlugin(...owner, raw, preview.preview.consentDigest, { store, trust }),
    ).toMatchObject({ answer: "restored" });
    expect((await pluginReadSettings(...owner))[0]?.enabled).toBe(false);
    expect(await discover()).toEqual([]);
    await toggle(true);
    expect(await discover()).toHaveLength(1);
    for (const next of ["1".repeat(64), digest]) {
      await f.admin.query(
        "update weft.private_plugin_packages set package_digest=$1 where plugin=$2",
        [next, installation],
      );
      expect(await discover()).toEqual([]);
      expect((await pluginReadSettings(...owner))[0]?.enabled).toBe(false);
    }
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("runs a package from before the upgrade on the first call of an assistant", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const {
    createPrivatePluginPackage,
    encodePrivateTrustConfig,
    inspectPrivatePluginPackage,
    installPrivatePlugin,
    parsePrivateTrustConfig,
    pluginReadSettings,
    setPluginRead,
    setPersonSites,
  } = await import("../../src/index.ts");
  const publisher = generateKeyPairSync("ed25519");
  const reviewer = generateKeyPairSync("ed25519");
  const keys = encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  });
  const trust = parsePrivateTrustConfig(keys);
  const store = await mkdtemp(join(tmpdir(), "upgrade-store-"));
  const directory = await mkdtemp(join(tmpdir(), "upgrade-"));
  const path = join(directory, "private-plugin-keys.json");
  const socketPath = join(directory, "l.sock");
  const socket = createServer();
  const manifest = {
    ...saluti,
    id: "com.example.before",
    publisher: "bottega",
    actions: saluti.actions.map((a) =>
      a.id !== "saluti.greeting.preview" ? a : { ...a, id: "saluti.before", mcp },
    ),
  };
  const raw = JSON.stringify(
    createPrivatePluginPackage({
      companyId: f.company,
      files: { "manifest.json": JSON.stringify(manifest), "plugin.mjs": "export {};\n" },
      publisherPrivateKey: publisher.privateKey,
      reviewerPrivateKey: reviewer.privateKey,
    }),
  );
  const preview = inspectPrivatePluginPackage(raw, f.company, trust, "en");
  if (!preview.ok) throw new Error(JSON.stringify(preview));
  const owner = [f.business, f.company, f.web] as const;
  try {
    // The launcher refuses a file that others may write, whatever the umask of who runs the test.
    await writeFile(path, keys, { mode: 0o600 });
    socket.listen(socketPath);
    await once(socket, "listening");
    expect(
      await installPrivatePlugin(...owner, raw, preview.preview.consentDigest, { store, trust }),
    ).toMatchObject({ answer: "installed" });
    const setting = (await pluginReadSettings(...owner)).find((s) => s.action === "saluti.before");
    if (!setting) throw new Error("Missing read setting");
    await setPluginRead(...owner, setting.installation, setting.digest, setting.action, true);
    await setPersonSites(f.business, f.company, f.web, f.web.id, [f.siteId]);
    const greeting = randomUUID();
    await f.admin.query(
      "insert into weft.plugin_data(company_id,id,plugin,contact_id,resource,record_key,label,value) values($1,$2,$3,$4,'saluti.greeting','before','Example','{}')",
      [f.company, greeting, setting.installation, f.contact],
    );
    const { rows } = await f.admin.query<{ code_digest: string }>(
      "select code_digest from weft.private_plugin_packages where plugin=$1",
      [setting.installation],
    );
    const review = approvalPath(store, rows[0]?.code_digest as string);
    const signed = JSON.parse(await readFile(review, "utf8"));
    // The version before the upgrade left the bundle in the store, and no review beside it.
    await rm(review);

    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.mocked(supervisor.targetLauncherReady).mockResolvedValue(true);
    // The host side of a supervisor whose launcher decides with the rule of the real one.
    vi.mocked(supervisor.startTargetSupervisor).mockResolvedValue({
      async run(work) {
        const launcher = { path, test: false };
        if (!(await approvedCode(store, work.digest, launcher, process.getuid?.())))
          return "context_denied";
        const reply = await work.call(
          { id: "list", token: work.token, method: "records.list", params: {} },
          work.signal as AbortSignal,
        );
        const listed = reply.ok ? (reply.result as { id: string }[]) : [];
        work.result?.({ references: listed.map(({ id }) => id) });
        return "complete";
      },
      async close() {},
    });
    const { token } = await fixtureCredential(f.admin, f.company, f.web.id, "read", "key");
    const signal = AbortSignal.timeout(10_000);
    const find = () =>
      pluginMcpTools(f.assistant, store, { socketPath })(
        f.company,
        token,
        signal,
        (work) =>
          withCompany(f.assistant, f.company, async (client) => {
            await proveCredential(client, { kind: "assistant", token });
            return work(client);
          }),
        "plugin_saluti_before",
      );

    // MCP of a published installation has the store and not the keys: it opens and writes nothing.
    vi.stubEnv("WEFT_PRIVATE_PLUGIN_KEYS", undefined);
    expect(await find()).toEqual([]);
    await expect(readFile(review)).rejects.toMatchObject({ code: "ENOENT" });

    vi.stubEnv("WEFT_PRIVATE_PLUGIN_KEYS", path);
    // A stored review that the reviewer did not sign gives no tool and no file either.
    const keep = async (approval: object) => {
      await f.admin.query("set session_replication_role=replica");
      await f.admin.query("update weft.private_plugin_packages set approval=$2 where plugin=$1", [
        setting.installation,
        approval,
      ]);
      await f.admin.query("reset session_replication_role");
    };
    await keep({
      ...signed,
      approval: {
        ...signed.approval,
        reviewMode: signed.approval.reviewMode === "manual" ? "automatic" : "manual",
      },
    });
    expect(await find()).toEqual([]);
    await expect(readFile(review)).rejects.toMatchObject({ code: "ENOENT" });
    await keep(signed);

    const [tool] = await find();
    expect(await tool?.call({})).toEqual({
      output: { references: [{ id: greeting, label: "Example" }] },
    });
    expect(JSON.parse(await readFile(review, "utf8"))).toEqual(signed);
  } finally {
    vi.unstubAllEnvs();
    vi.mocked(supervisor.targetLauncherReady).mockReset();
    vi.mocked(supervisor.startTargetSupervisor).mockReset();
    vi.spyOn(process, "platform", "get").mockRestore();
    socket.close();
    await rm(store, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
});

it("finds the Sales card from before its lists, and no card with another right", async () => {
  await installOfficialPlugin(f.business, f.company, f.web, "com.weft.tax-it");
  await installOfficialPlugin(f.business, f.company, f.web, "com.weft.vendite");
  const {
    rows: [sales],
  } = await f.admin.query(
    "select id,manifest from weft.plugins where plugin_id='com.weft.vendite'",
  );
  expect(sales.manifest.data.touches).toBeDefined();
  const found = (card: object) =>
    withCompany(f.assistant, f.company, async (client) => {
      await proveCredential(client, { kind: "assistant", token: f.token });
      return (
        await client.query("select weft.assistant_plugin_installation($1) as id", [
          JSON.stringify(card),
        ])
      ).rows[0].id;
    });
  const run = async (card: object) =>
    withCompany(f.assistant, f.company, async (client) => {
      await proveCredential(client, { kind: "assistant", token: f.token });
      return (
        await client.query(
          "select * from weft.assistant_plugin_read($1,$2,'sales.quotes.list',1,null,null)",
          [sales.id, JSON.stringify(card)],
        )
      ).rows.length;
    });
  const { touches: _touches, ...data } = sales.manifest.data;
  await f.admin.query("update weft.plugins set manifest=$2 where id=$1", [
    sales.id,
    JSON.stringify({ ...sales.manifest, data }),
  ]);
  const rows = await run({ ...sales.manifest, data });
  expect(await found(sales.manifest)).toBe(sales.id);
  expect(await run(sales.manifest)).toBe(rows);
  const other = { ...sales.manifest, data: { ...sales.manifest.data, grants: [] } };
  expect(await found(other)).toBeNull();
  await expect(
    run(other).then((count) => count || Promise.reject(Error("none"))),
  ).rejects.toThrow();
});
