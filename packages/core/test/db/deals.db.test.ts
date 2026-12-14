// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BUSINESS_ROLE,
  createContact,
  createDeal,
  createDealStage,
  createOwner,
  createPerson,
  createSite,
  DealDeniedError,
  issueInstallCode,
  listDealStages,
  listDeals,
  markContactCustomer,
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
  withCompany,
} from "../../src/index.ts";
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
let anna: string;

async function actor(id: string): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(database, id) };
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

beforeAll(async () => {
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
  milano = await createSite(business, companyId, owner, "Milano");
  const torino = await createSite(business, companyId, owner, "Torino");
  giulia = await member("Giulia", await role("sales"), milano);
  luca = await member("Luca", await role("sales"), torino);
  paolo = await member("Paolo", await role("site_manager"), milano);
  nina = await member("Nina", await role("warehouse"), milano);
  rita = await member("Rita", await role("read_only"), milano);
  anna = await createContact(business, companyId, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    siteId: milano,
  });
});

afterAll(async () => {
  await business?.end();
  await runtime?.end();
  await database?.drop();
});

it("Giulia's deals stay with Anna in Milano, a won deal makes her a customer once, and undo restores the stage", async () => {
  const chair = await createDeal(business, companyId, giulia, anna, "Sedia in faggio");
  const table = await createDeal(business, companyId, giulia, anna, "Tavolo in rovere");
  const titles = ["Sedia in faggio", "Tavolo in rovere"];
  const giuliaDeals = await listDeals(business, companyId, giulia, anna);
  expect(giuliaDeals.map((deal) => deal.title).sort()).toEqual(titles);
  expect(giuliaDeals.every((deal) => deal.contactId === anna)).toBe(true);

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
  await expect(
    createDealStage(business, companyId, giulia, "lost", null, "Rinuncia", "gray"),
  ).rejects.toBeInstanceOf(DealDeniedError);

  const proposed = await moveDeal(business, companyId, giulia, chair, proposal.id);
  expect(proposed.changed).toBe(true);
  expect(proposed.type).toBe("in_progress");
  const proposedHistory = await readRecordHistory(business, companyId, giulia, "deal", chair, null);
  expect(proposedHistory?.rows.some((row) => row.action === "core.deal.created")).toBe(true);
  expect(proposedHistory?.rows.find((row) => row.action === "core.deal.moved")?.canUndo).toBe(true);

  const wonMove = await moveDeal(business, companyId, giulia, chair, won.id);
  expect(wonMove.changed).toBe(true);
  expect(wonMove.type).toBe("won");
  const customer = await markContactCustomer(business, companyId, giulia, anna);
  expect(customer).not.toBeNull();
  const statuses = await readContactStatuses(business, companyId, giulia);
  expect(statuses.find((status) => status.id === customer)?.type).toBe("customer");
  expect(await markContactCustomer(business, companyId, giulia, anna)).toBeNull();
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
