// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  BUSINESS_ROLE,
  ContactInputError,
  changePlugin,
  createContact,
  createDeal,
  createDealStage,
  createOwner,
  createPerson,
  createSite,
  DealDeniedError,
  installOfficialPlugin,
  issueInstallCode,
  listDealStages,
  listDeals,
  MIGRATOR_ROLE,
  mergeContacts,
  moveDeal,
  type PersonActor,
  RUNTIME_ROLE,
  readContactStatus,
  readContactStatuses,
  readRecordHistory,
  readRoles,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  unmergeContacts,
  VENDITE_ID,
  venditeAccess,
  venditeUserDisable,
  withCompany,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const companyId = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let owner: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let paolo: PersonActor;
let nina: PersonActor;
let rita: PersonActor;
let milano: string;
let torino: string;
let anna: string;
let elena: PersonActor;
let chair: string;
let proposalId: string;

async function actor(id: string): Promise<PersonActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

async function role(key: string): Promise<string> {
  const found = (await readRoles(business, companyId, owner)).find((item) => item.readyKey === key);
  if (found === undefined) throw new Error(`${key} is missing`);
  return found.id;
}

async function member(name: string, roleId: string, siteId: string): Promise<PersonActor> {
  const id = await createPerson(
    business,
    companyId,
    owner,
    { name, email: `${name.toLowerCase()}@example.test` },
    passwordHash,
  );
  await setPersonRoles(business, companyId, owner, id, [roleId]);
  await setPersonSites(business, companyId, owner, id, [siteId]);
  return actor(id);
}

async function statusChangeCount(): Promise<number> {
  const admin = await database.connect("admin");
  const result = await admin.query<{ n: number }>(
    `select count(*)::int as n from weft.contact_status_changes
      where company_id = $1 and contact_id = $2`,
    [companyId, anna],
  );
  return result.rows[0]?.n ?? 0;
}

async function becameCustomerFacts(): Promise<number> {
  const admin = await database.connect("admin");
  const result = await admin.query<{ n: number }>(
    `select count(*)::int as n from weft.audit_facts
      where company_id = $1 and target_id = $2
        and action_id = 'core.contact.became_customer' and outcome = 'succeeded'`,
    [companyId, anna],
  );
  return result.rows[0]?.n ?? 0;
}

async function wonMoveFact(dealId: string): Promise<{ actor_name: string; kind: string | null }> {
  const admin = await database.connect("admin");
  const result = await admin.query<{ actor_name: string; kind: string | null }>(
    `select f.actor_name, c.body #>> '{previous,3}' as kind
       from weft.audit_facts f
       join weft.audit_content c
         on c.company_id = f.company_id and c.fact_id = f.id
      where f.company_id = $1 and f.target_id = $2
        and f.action_id = 'core.deal.moved' and f.outcome = 'succeeded'
        and c.body #>> '{previous,3}' = 'won'
      order by f.occurred_at desc
      limit 1`,
    [companyId, dealId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("the won move has no fact");
  return row;
}

beforeAll(async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE) });
  await withCompany(runtime, companyId, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
      companyId,
    ]),
  );
  const code = await issueInstallCode(runtime, companyId);
  owner = await actor(
    await createOwner(
      runtime,
      companyId,
      { code, name: "Marco", email: "marco@example.test" },
      passwordHash,
    ),
  );
  expect(await installOfficialPlugin(business, companyId, owner, "com.weft.tax-it")).toEqual({
    answer: "installed",
  });
  const installed = await installOfficialPlugin(business, companyId, owner, VENDITE_ID);
  expect(installed.answer).toBe("installed");
  milano = await createSite(business, companyId, owner, "Milano");
  torino = await createSite(business, companyId, owner, "Torino");
  giulia = await member("Giulia", await role("sales"), milano);
  luca = await member("Luca", await role("sales"), torino);
  paolo = await member("Paolo", await role("site_manager"), milano);
  elena = await member("Elena", await role("site_manager"), torino);
  nina = await member("Nina", await role("warehouse"), milano);
  rita = await member("Rita", await role("read_only"), milano);
  anna = await createContact(business, companyId, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

it("Giulia's deals stay with Anna in Milano, a won deal makes her a customer once, and undo restores the stage", async () => {
  chair = await createDeal(business, companyId, giulia, anna, "Sedia in faggio");
  const table = await createDeal(business, companyId, giulia, anna, "Tavolo in rovere");
  const titles = ["Sedia in faggio", "Tavolo in rovere"];
  const giuliaDeals = await listDeals(business, companyId, giulia, anna);
  expect(giuliaDeals.map((deal) => deal.title).sort()).toEqual(titles);
  expect(giuliaDeals.every((deal) => deal.contactId === anna && deal.canMove)).toBe(true);
  expect((await listDeals(business, companyId, rita, anna)).every((deal) => !deal.canMove)).toBe(
    true,
  );

  expect(await listDeals(business, companyId, luca, null)).toEqual([]);
  expect(await listDeals(business, companyId, luca, anna)).toEqual([]);
  await expect(createDeal(business, companyId, luca, anna, "Lampada")).rejects.toBeInstanceOf(
    DealDeniedError,
  );
  await expect(moveDeal(business, companyId, luca, chair, chair)).rejects.toBeInstanceOf(
    DealDeniedError,
  );

  expect(
    (await listDeals(business, companyId, paolo, anna)).map((deal) => deal.title).sort(),
  ).toEqual(titles);
  expect(
    (await listDeals(business, companyId, rita, anna)).map((deal) => deal.title).sort(),
  ).toEqual(titles);
  await expect(createDeal(business, companyId, rita, anna, "Lampada")).rejects.toBeInstanceOf(
    DealDeniedError,
  );
  expect(await listDeals(business, companyId, nina, null)).toEqual([]);
  await expect(createDeal(business, companyId, nina, anna, "Scaffale")).rejects.toBeInstanceOf(
    DealDeniedError,
  );

  const stages = await listDealStages(business, companyId, owner);
  const proposal = stages.find((stage) => stage.readyKey === "proposal" && stage.parentId === null);
  const won = stages.find((stage) => stage.readyKey === "won" && stage.parentId === null);
  const lost = stages.find((stage) => stage.readyKey === "lost" && stage.parentId === null);
  if (proposal === undefined || won === undefined || lost === undefined) {
    throw new Error("the ready stages are missing");
  }
  proposalId = proposal.id;
  await expect(
    createDealStage(business, companyId, giulia, "lost", null, "Rinuncia", "gray"),
  ).rejects.toBeInstanceOf(DealDeniedError);

  const proposed = await moveDeal(business, companyId, giulia, chair, proposal.id);
  expect(proposed.changed).toBe(true);
  expect(proposed.type).toBe("in_progress");
  const proposedHistory = await readRecordHistory(business, companyId, giulia, "deal", chair, null);
  expect(proposedHistory?.rows.some((row) => row.action === "core.deal.created")).toBe(true);
  expect(proposedHistory?.rows.find((row) => row.action === "core.deal.moved")?.canUndo).toBe(true);

  const beforeWon = await statusChangeCount();
  const wonMove = await moveDeal(business, companyId, giulia, chair, won.id);
  expect(wonMove.changed).toBe(true);
  expect(wonMove.type).toBe("won");
  const statuses = await readContactStatuses(business, companyId, giulia);
  const afterChair = await readContactStatus(business, companyId, giulia, anna);
  expect(statuses.find((status) => status.id === afterChair?.statusId)?.type).toBe("customer");
  expect(await statusChangeCount()).toBe(beforeWon + 1);
  const contactHistory = await readRecordHistory(
    business,
    companyId,
    giulia,
    "contact",
    anna,
    null,
  );
  expect(contactHistory?.rows.some((row) => row.action === "core.contact.became_customer")).toBe(
    true,
  );
  const wonAgain = await moveDeal(business, companyId, giulia, table, won.id);
  expect(wonAgain.changed).toBe(true);
  expect(wonAgain.type).toBe("won");
  expect(await statusChangeCount()).toBe(beforeWon + 1);
  expect(await becameCustomerFacts()).toBe(1);
  const wonFact = await wonMoveFact(chair);
  expect(wonFact.actor_name).toBe(giulia.id.toLowerCase());
  expect(wonFact.kind).toBe("won");

  const wonHistory = await readRecordHistory(business, companyId, giulia, "deal", chair, null);
  const moves = wonHistory?.rows.filter((row) => row.action === "core.deal.moved") ?? [];
  expect(moves[0]?.canUndo).toBe(true);
  expect(moves[1]?.canUndo).toBe(false);
  await undoHistory(business, companyId, giulia, "deal", chair, moves[0]?.id ?? "");
  const restored = (await listDeals(business, companyId, giulia, anna)).find(
    (deal) => deal.id === chair,
  );
  expect(restored?.stageId).toBe(proposal.id);
  const still = await readContactStatus(business, companyId, giulia, anna);
  expect(statuses.find((status) => status.id === still?.statusId)?.type).toBe("customer");

  const sub = await createDealStage(business, companyId, owner, null, lost.id, "Rinuncia", "gray");
  const parked = await moveDeal(business, companyId, giulia, table, sub);
  expect(parked.changed).toBe(true);
  expect(parked.type).toBe("lost");
  const parkedDeal = (await listDeals(business, companyId, giulia, anna)).find(
    (deal) => deal.id === table,
  );
  expect(parkedDeal?.stageId).toBe(sub);
});

it("brings a merged contact's deal to the survivor and returns it on unmerge", async () => {
  const chiara = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Chiara Verdi",
    siteId: milano,
  });
  const lamp = await createDeal(business, companyId, owner, chiara, "Lampada");
  await venditeUserDisable(business, companyId, owner);
  await expect(mergeContacts(business, companyId, owner, anna, chiara)).rejects.toBeInstanceOf(
    ContactInputError,
  );
  await changePlugin(business, companyId, owner, "enable", VENDITE_ID);
  await mergeContacts(business, companyId, owner, anna, chiara);
  const onAnna = (await listDeals(business, companyId, owner, anna)).find(
    (deal) => deal.id === lamp,
  );
  expect(onAnna?.contactId).toBe(anna);
  expect(await listDeals(business, companyId, owner, chiara)).toEqual([]);
  await venditeUserDisable(business, companyId, owner);
  await expect(unmergeContacts(business, companyId, owner, anna, chiara)).rejects.toBeInstanceOf(
    ContactInputError,
  );
  await changePlugin(business, companyId, owner, "enable", VENDITE_ID);
  vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_report_stale");
  try {
    await expect(unmergeContacts(business, companyId, owner, anna, chiara)).rejects.toThrow();
    await expect(moveDeal(business, companyId, owner, lamp, proposalId)).rejects.toBeInstanceOf(
      DealDeniedError,
    );
  } finally {
    vi.mocked(gate.targetBarrierStatus).mockResolvedValue("barrier_ready");
  }
  await unmergeContacts(business, companyId, owner, anna, chiara);
  const back = (await listDeals(business, companyId, owner, chiara)).find(
    (deal) => deal.id === lamp,
  );
  expect(back?.contactId).toBe(chiara);
});

it("hides Milano deals from a Torino site manager, refuses a read-only move, and shows both to the owner", async () => {
  expect(await listDeals(business, companyId, elena, null)).toEqual([]);
  await expect(moveDeal(business, companyId, rita, chair, proposalId)).rejects.toBeInstanceOf(
    DealDeniedError,
  );
  const titles = (await listDeals(business, companyId, owner, null)).map((deal) => deal.title);
  expect(titles).toEqual(expect.arrayContaining(["Sedia in faggio", "Tavolo in rovere"]));
});

it("refuses stage names to warehouse and still lists them for read only", async () => {
  await expect(listDealStages(business, companyId, nina)).rejects.toMatchObject({ code: "42501" });
  expect((await listDealStages(business, companyId, rita)).length).toBeGreaterThan(0);
});

it("keeps readable deals when Sales is off", async () => {
  const disabled = await venditeUserDisable(business, companyId, owner);
  expect(disabled.answer === "disabled" || disabled.answer === "unchanged").toBe(true);
  await expect(createDeal(business, companyId, owner, anna, "Refused")).rejects.toBeInstanceOf(
    DealDeniedError,
  );
  expect(await venditeAccess(business, companyId, owner)).toBe("plugin_disabled");
  const titles = (await listDeals(business, companyId, giulia, null)).map((deal) => deal.title);
  expect(titles).toEqual(expect.arrayContaining(["Sedia in faggio", "Tavolo in rovere"]));
  expect((await listDeals(business, companyId, owner, null)).every((row) => !row.canMove)).toBe(
    true,
  );
  expect((await changePlugin(business, companyId, owner, "enable", VENDITE_ID)).answer).toBe(
    "enabled",
  );
});

const MERGE_FIELDS = [
  "activities",
  "address",
  "email",
  "name",
  "notes",
  "phone",
  "source",
  "status",
];

async function counted(sql: string, values: unknown[]): Promise<number> {
  const admin = await database.connect("admin");
  const result = await admin.query<{ n: number }>(sql, values);
  return result.rows[0]?.n ?? 0;
}

async function personWithRole(
  name: string,
  bundles: { resource: string; operation: string; fields: string[]; scope: string }[],
): Promise<{ person: PersonActor; roleId: string }> {
  const migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE) });
  try {
    const roleId = await withCompany(migrator, companyId, async (client) => {
      const made = await client.query<{ id: string }>(
        "insert into weft.roles (company_id, name) values ($1, $2) returning id",
        [companyId, `Ruolo di ${name}`],
      );
      const id = made.rows[0]?.id;
      if (id === undefined) throw new Error("the role was not created");
      for (const bundle of bundles) {
        await client.query(
          `insert into weft.role_grants
             (company_id, role_id, resource, operation, fields, scope)
           values ($1, $2, $3, $4, $5, $6)`,
          [companyId, id, bundle.resource, bundle.operation, bundle.fields, bundle.scope],
        );
      }
      return id;
    });
    const id = await createPerson(
      business,
      companyId,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, companyId, owner, id, [roleId]);
    await setPersonSites(business, companyId, owner, id, [milano]);
    return { person: await actor(id), roleId };
  } finally {
    await migrator.end();
  }
}

async function grantDealUpdate(roleId: string, scope: string): Promise<void> {
  const migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE) });
  try {
    await withCompany(migrator, companyId, (client) =>
      client.query(
        `insert into weft.role_grants
           (company_id, role_id, resource, operation, fields, scope)
         values ($1, $2, 'deal', 'update', '{title,stage}', $3)`,
        [companyId, roleId, scope],
      ),
    );
  } finally {
    await migrator.end();
  }
}

async function clearDealGrants(roleId: string): Promise<void> {
  const migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE) });
  try {
    await withCompany(migrator, companyId, (client) =>
      client.query("delete from weft.role_grants where role_id = $1 and resource = 'deal'", [
        roleId,
      ]),
    );
  } finally {
    await migrator.end();
  }
}

it("rolls a denied customer follow back and leaves the deal, the contact and every succeeded fact unchanged", async () => {
  // Irene may move a deal and may not change a contact's status. Won asks for
  // both, in one transaction. The attempt of the move is already committed, so
  // the registry records that call as failed and keeps none of the effect.
  const sofia = await createContact(business, companyId, giulia, {
    kind: "person",
    name: "Sofia Greco",
    siteId: milano,
  });
  const shelf = await createDeal(business, companyId, giulia, sofia, "Mensola");
  const { person: irene } = await personWithRole("Irene", [
    { resource: "deal", operation: "update", fields: ["title", "stage"], scope: "site" },
  ]);
  const stages = await listDealStages(business, companyId, owner);
  const proposal = stages.find((stage) => stage.readyKey === "proposal" && stage.parentId === null);
  const won = stages.find((stage) => stage.readyKey === "won" && stage.parentId === null);
  if (proposal === undefined || won === undefined) throw new Error("the ready stages are missing");
  const opened = await moveDeal(business, companyId, irene, shelf, proposal.id);
  expect(opened.changed).toBe(true);
  expect(opened.type).toBe("in_progress");

  const beforeStatus = await counted(
    `select count(*)::int as n from weft.contact_status_changes
      where company_id = $1 and contact_id = $2`,
    [companyId, sofia],
  );
  const succeededMoves = await counted(
    `select count(*)::int as n from weft.audit_facts
      where company_id = $1 and target_id = $2
        and action_id = 'core.deal.moved' and outcome = 'succeeded'`,
    [companyId, shelf],
  );
  const moves = await counted(
    "select count(*)::int as n from weft.deal_moves where company_id = $1 and deal_id = $2",
    [companyId, shelf],
  );
  await expect(moveDeal(business, companyId, irene, shelf, won.id)).rejects.toBeInstanceOf(
    DealDeniedError,
  );

  const stayed = (await listDeals(business, companyId, giulia, sofia)).find(
    (deal) => deal.id === shelf,
  );
  expect(stayed?.stageId).toBe(proposal.id);
  const statuses = await readContactStatuses(business, companyId, giulia);
  const status = await readContactStatus(business, companyId, giulia, sofia);
  expect(statuses.find((item) => item.id === status?.statusId)?.type).not.toBe("customer");
  expect(
    await counted(
      `select count(*)::int as n from weft.contact_status_changes
        where company_id = $1 and contact_id = $2`,
      [companyId, sofia],
    ),
  ).toBe(beforeStatus);
  expect(
    await counted(
      "select count(*)::int as n from weft.deal_moves where company_id = $1 and deal_id = $2",
      [companyId, shelf],
    ),
  ).toBe(moves);
  expect(
    await counted(
      `select count(*)::int as n from weft.audit_facts
        where company_id = $1 and target_id = $2
          and action_id = 'core.deal.moved' and outcome = 'succeeded'`,
      [companyId, shelf],
    ),
  ).toBe(succeededMoves);
  expect(
    await counted(
      `select count(*)::int as n from weft.audit_facts
        where company_id = $1 and target_id = $2
          and action_id = 'core.deal.moved' and outcome = 'failed'`,
      [companyId, shelf],
    ),
  ).toBe(1);
  expect(
    await counted(
      `select count(*)::int as n from weft.audit_facts
        where company_id = $1 and target_id = $2
          and action_id = 'core.contact.became_customer'`,
      [companyId, sofia],
    ),
  ).toBe(0);
});

it("requires deal update on both contacts before a merge and before undoing it", async () => {
  const survivor = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Chiara Neri",
    siteId: milano,
  });
  const absorbed = await createContact(business, companyId, owner, {
    kind: "person",
    name: "Nina Neri",
    siteId: torino,
  });
  const shelf = await createDeal(business, companyId, owner, absorbed, "Scaffale");
  const { person: pietro, roleId } = await personWithRole("Pietro", [
    { resource: "contact", operation: "read", fields: MERGE_FIELDS, scope: "all" },
    { resource: "contact", operation: "update", fields: MERGE_FIELDS, scope: "all" },
    { resource: "deal", operation: "update", fields: ["title", "stage"], scope: "site" },
  ]);
  const held = async (contactId: string) =>
    (await listDeals(business, companyId, owner, contactId)).find((deal) => deal.id === shelf)
      ?.contactId;

  const refused = await mergeContacts(business, companyId, pietro, survivor, absorbed).catch(
    (caught: unknown) => caught,
  );
  expect(refused).toBeInstanceOf(ContactInputError);
  expect((refused as ContactInputError).problem).toBe("merge");
  expect(await held(absorbed)).toBe(absorbed);

  await grantDealUpdate(roleId, "all");
  await mergeContacts(business, companyId, pietro, survivor, absorbed);
  expect(await held(survivor)).toBe(survivor);
  expect(await held(absorbed)).toBeUndefined();

  await clearDealGrants(roleId);
  const blocked = await unmergeContacts(business, companyId, pietro, survivor, absorbed).catch(
    (caught: unknown) => caught,
  );
  expect(blocked).toBeInstanceOf(ContactInputError);
  expect((blocked as ContactInputError).problem).toBe("merge");
  expect(await held(survivor)).toBe(survivor);

  await grantDealUpdate(roleId, "all");
  await unmergeContacts(business, companyId, pietro, survivor, absorbed);
  expect(await held(absorbed)).toBe(absorbed);
  expect(await held(survivor)).toBeUndefined();
});
