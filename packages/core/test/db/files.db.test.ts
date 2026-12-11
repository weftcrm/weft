// SPDX-License-Identifier: AGPL-3.0-only
// Files on PostgreSQL (slice S23). Giulia attaches a PDF to Anna; Luca, in the
// other site, sees nothing of that contact or file. Caps and retention run in
// their own databases: one database holds one company. The file root is a
// temporary directory. Nothing here sets WEFT_FILE_ROOT.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ActionDeniedError,
  attachContactFile,
  BUSINESS_ROLE,
  capabilityTokenHash,
  createContact,
  createContactFileCapability,
  createOwner,
  createPerson,
  createSite,
  FILE_LIMITS,
  issueInstallCode,
  JOBS_ROLE,
  openContactFileDownload,
  type PersonActor,
  RUNTIME_ROLE,
  readContact,
  readContactFileCapabilities,
  readContactFiles,
  readRecordHistory,
  readRoles,
  removeContactFile,
  revokeContactFileCapability,
  type StoredUpload,
  setPersonRoles,
  setPersonSites,
  sweepStoredFiles,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const passwordHash = async () => "hash-of-a-fixture-password";
let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let admin: pg.Client;
let root: string;
let owner: PersonActor;
let giulia: PersonActor;
let luca: PersonActor;
let anna: string;
let paolo: string;
let serial = 0;
const shops: { pools: pg.Pool[]; database: TestDatabase }[] = [];

async function person(id: string, on: TestDatabase = database): Promise<PersonActor> {
  return { kind: "user", id, session: await openFullSession(on, id) };
}

async function pdf(
  displayName: string,
  byteSize?: number,
): Promise<{ file: StoredUpload; body: Buffer }> {
  serial += 1;
  const body = Buffer.from(`%PDF-1.4\n% weft-s23 ${serial}\n`);
  const tempPath = path.join(root, "tmp", randomUUID());
  await mkdir(path.dirname(tempPath), { recursive: true });
  await writeFile(tempPath, body);
  return {
    body,
    file: {
      tempPath,
      sha256: createHash("sha256").update(body).digest(),
      byteSize: byteSize ?? body.length,
      mediaType: "application/pdf",
      displayName,
    },
  };
}

function attach(
  companyId: string,
  actor: PersonActor,
  contactId: string,
  file: StoredUpload,
  pool: pg.Pool = business,
): Promise<string> {
  return attachContactFile(pool, companyId, actor, contactId, file, root);
}

async function readBody(opened: Awaited<ReturnType<typeof openContactFileDownload>>) {
  if (opened === undefined) return undefined;
  const reader = opened.body.getReader();
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      parts.push(step.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(parts);
}

async function openCompany(email: string, name: string) {
  const isolated = await createTestDatabase();
  const shopRuntime = new pg.Pool({ connectionString: isolated.urlFor(RUNTIME_ROLE) });
  const shopBusiness = new pg.Pool({ connectionString: isolated.urlFor(BUSINESS_ROLE) });
  const shopJobs = new pg.Pool({ connectionString: isolated.urlFor(JOBS_ROLE) });
  shops.push({ pools: [shopRuntime, shopBusiness, shopJobs], database: isolated });
  const id = randomUUID();
  await withCompany(shopRuntime, id, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, $2)", [id, name]),
  );
  const code = await issueInstallCode(shopRuntime, id);
  const made = await person(
    await createOwner(shopRuntime, id, { code, name: "Marco", email }, passwordHash),
    isolated,
  );
  const site = await createSite(shopBusiness, id, made, "Sede");
  const shopAdmin = await isolated.connect("admin");
  return {
    id,
    owner: made,
    site,
    business: shopBusiness,
    jobs: shopJobs,
    admin: shopAdmin,
  };
}

function contactOf(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  site: string,
  name: string,
) {
  return createContact(pool, companyId, actor, { kind: "person", name, siteId: site });
}

async function liveCount(companyId: string, client: pg.Client = admin): Promise<number> {
  const result = await client.query<{ n: number }>(
    `select count(*)::int as n from weft.files
      where company_id = $1 and removed_at is null`,
    [companyId],
  );
  return result.rows[0]?.n ?? 0;
}

async function fileCount(companyId: string, client: pg.Client = admin): Promise<number> {
  const result = await client.query<{ n: number }>(
    "select count(*)::int as n from weft.files where company_id = $1",
    [companyId],
  );
  return result.rows[0]?.n ?? 0;
}

async function objectNames(companyId: string): Promise<string[]> {
  try {
    return await readdir(path.join(root, companyId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function latest(contact: string, action: string, viewer: PersonActor = giulia) {
  const view = await readRecordHistory(business, company, viewer, "contact", contact);
  const rows = [...(view?.rows ?? [])].filter((row) => row.action === action);
  rows.sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt));
  const found = rows[0];
  if (found === undefined) throw new Error(`fixture has no ${action} fact`);
  return found;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "weft-s23-"));
  await mkdir(path.join(root, "tmp"), { recursive: true });
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE) });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE) });
  jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE) });
  admin = await database.connect("admin");
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  owner = await person(
    await createOwner(
      runtime,
      company,
      { code, name: "Marco", email: "marco@example.test" },
      passwordHash,
    ),
  );
  const milano = await createSite(business, company, owner, "Milano");
  const torino = await createSite(business, company, owner, "Torino");
  const sales = (await readRoles(business, company, owner)).find(
    (role) => role.readyKey === "sales",
  );
  if (sales === undefined) throw new Error("the sales role is missing");
  const salesRole = sales;
  async function salesperson(name: string, siteId: string): Promise<PersonActor> {
    const id = await createPerson(
      business,
      company,
      owner,
      { name, email: `${name.toLowerCase()}@example.test` },
      passwordHash,
    );
    await setPersonRoles(business, company, owner, id, [salesRole.id]);
    await setPersonSites(business, company, owner, id, [siteId]);
    return person(id);
  }
  giulia = await salesperson("Giulia", milano);
  luca = await salesperson("Luca", torino);
  anna = await createContact(business, company, giulia, {
    kind: "person",
    name: "Anna Bianchi",
    phone: "+39 02 0000 0101",
    siteId: milano,
  });
  paolo = await createContact(business, company, luca, {
    kind: "person",
    name: "Paolo Bianchi",
    siteId: torino,
  });
});

afterAll(async () => {
  await admin?.end();
  await jobs?.end();
  await business?.end();
  await runtime?.end();
  for (const shop of shops) {
    await Promise.all(shop.pools.map((pool) => pool.end()));
    await shop.database.drop();
  }
  await database?.drop();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

it("files demo Giulia attaches a PDF to Anna, the link works once, and Luca sees nothing of it", async () => {
  const made = await pdf("scheda.pdf");
  const fileId = await attach(company, giulia, anna, made.file);
  const listed = await readContactFiles(business, company, giulia, anna);
  expect(listed.map((row) => row.id)).toContain(fileId);
  expect(listed.find((row) => row.id === fileId)?.displayName).toBe("scheda.pdf");
  expect(await readContactFiles(business, company, luca, anna)).toEqual([]);
  expect(await readContactFiles(business, company, giulia, randomUUID())).toEqual([]);
  expect(await readContactFiles(business, company, luca, paolo)).toEqual([]);
  expect(await readContact(business, company, luca, anna)).toBeNull();
  expect(await readContact(business, company, luca, randomUUID())).toBeNull();
  expect((await readContact(business, company, giulia, anna))?.name).toBe("Anna Bianchi");
  expect((await readContact(business, company, luca, paolo))?.name).toBe("Paolo Bianchi");

  const issued = await createContactFileCapability(business, company, giulia, anna, fileId);
  const links = await readContactFileCapabilities(business, company, giulia, anna);
  expect(links.map((link) => link.id)).toContain(issued.capabilityId);
  const stored = await admin.query<{ hash: string; expires_at: Date }>(
    `select encode(token_hash, 'hex') as hash, expires_at
       from weft.file_capabilities where company_id = $1 and id = $2`,
    [company, issued.capabilityId],
  );
  expect(stored.rows[0]?.hash).toBe(capabilityTokenHash(issued.token).toString("hex"));
  const days = (new Date(stored.rows[0]?.expires_at ?? 0).getTime() - Date.now()) / 86_400_000;
  expect(days).toBeGreaterThan(6);
  expect(days).toBeLessThan(8);
  const leaked = await admin.query<{ n: number }>(
    `select count(*)::int as n from weft.audit_content
      where company_id = $1 and position($2 in body::text) > 0`,
    [company, issued.token],
  );
  expect(leaked.rows[0]?.n).toBe(0);

  const got = await readBody(
    await openContactFileDownload(business, company, giulia, anna, fileId, issued.token, root),
  );
  expect(got?.equals(made.body)).toBe(true);
  expect(
    await openContactFileDownload(business, company, luca, anna, fileId, issued.token, root),
  ).toBeUndefined();
  await expect(removeContactFile(business, company, luca, anna, fileId)).rejects.toMatchObject({
    reason: "database",
  });
  await expect(
    removeContactFile(business, company, giulia, anna, randomUUID()),
  ).rejects.toMatchObject({ reason: "database" });
  await expect(
    createContactFileCapability(business, company, luca, anna, fileId),
  ).rejects.toMatchObject({ reason: "database" });
  expect((await readContactFiles(business, company, giulia, anna)).map((row) => row.id)).toContain(
    fileId,
  );
});

it("files refuse a byte over 8 MB, an 11th file on a contact and a 51st in the company", async () => {
  const shop = await openCompany("marco-limiti@example.test", "Limiti Esempio");
  const first = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const empty = await pdf("vuoto.pdf", 0);
  await expect(attach(shop.id, shop.owner, first, empty.file, shop.business)).rejects.toMatchObject(
    { problem: "empty" },
  );
  const over = await pdf("grande.pdf", FILE_LIMITS.maxBytes + 1);
  await expect(attach(shop.id, shop.owner, first, over.file, shop.business)).rejects.toMatchObject({
    problem: "too_big",
  });
  for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
    const made = await pdf(`scheda-${n}.pdf`);
    await attach(shop.id, shop.owner, first, made.file, shop.business);
  }
  const extra = await pdf("undicesimo.pdf");
  await expect(attach(shop.id, shop.owner, first, extra.file, shop.business)).rejects.toMatchObject(
    { problem: "too_many" },
  );
  for (let c = 0; c < 4; c += 1) {
    const id = await contactOf(shop.business, shop.id, shop.owner, shop.site, `Cliente ${c + 2}`);
    for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
      const made = await pdf(`altro-${c}-${n}.pdf`);
      await attach(shop.id, shop.owner, id, made.file, shop.business);
    }
  }
  expect(await liveCount(shop.id, shop.admin)).toBe(FILE_LIMITS.maxPerCompany);
  const sixth = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente sei");
  const past = await pdf("cinquantuno.pdf");
  await expect(attach(shop.id, shop.owner, sixth, past.file, shop.business)).rejects.toMatchObject({
    problem: "company",
  });
  expect(await liveCount(shop.id, shop.admin)).toBe(FILE_LIMITS.maxPerCompany);
  expect(await readContactFiles(shop.business, shop.id, shop.owner, first)).toHaveLength(
    FILE_LIMITS.maxPerRecord,
  );
}, 180_000);

it("files accept a file of exactly 8 MB, 10 files on a contact and 50 in the company", async () => {
  const shop = await openCompany("marco-tutto@example.test", "Accetta Esempio");
  const first = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const exact = await pdf("esatto.pdf", FILE_LIMITS.maxBytes);
  const fileId = await attach(shop.id, shop.owner, first, exact.file, shop.business);
  const row = (await readContactFiles(shop.business, shop.id, shop.owner, first)).find(
    (item) => item.id === fileId,
  );
  expect(row?.byteSize).toBe(FILE_LIMITS.maxBytes);
  expect(row?.mediaType).toBe("application/pdf");
  for (let n = 1; n < FILE_LIMITS.maxPerRecord; n += 1) {
    const made = await pdf(`scheda-${n}.pdf`);
    await attach(shop.id, shop.owner, first, made.file, shop.business);
  }
  for (let c = 0; c < 4; c += 1) {
    const id = await contactOf(shop.business, shop.id, shop.owner, shop.site, `Cliente ${c + 2}`);
    for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
      const made = await pdf(`altro-${c}-${n}.pdf`);
      await attach(shop.id, shop.owner, id, made.file, shop.business);
    }
  }
  expect(await liveCount(shop.id, shop.admin)).toBe(FILE_LIMITS.maxPerCompany);
  expect(await readContactFiles(shop.business, shop.id, shop.owner, first)).toHaveLength(
    FILE_LIMITS.maxPerRecord,
  );
}, 180_000);

it("a revoked link and an expired link download nothing, the same as a missing file", async () => {
  const made = await pdf("revoca.pdf");
  const fileId = await attach(company, giulia, anna, made.file);
  const issued = await createContactFileCapability(business, company, giulia, anna, fileId);
  const first = await readBody(
    await openContactFileDownload(business, company, giulia, anna, fileId, issued.token, root),
  );
  expect(first?.equals(made.body)).toBe(true);
  await revokeContactFileCapability(business, company, owner, anna, fileId, issued.capabilityId);
  expect(
    await openContactFileDownload(business, company, giulia, anna, fileId, issued.token, root),
  ).toBeUndefined();
  expect(
    await openContactFileDownload(
      business,
      company,
      giulia,
      anna,
      randomUUID(),
      issued.token,
      root,
    ),
  ).toBeUndefined();
  const revoked = await latest(anna, "core.contact.file_capability_revoked");
  expect(revoked.canUndo).toBe(false);
  await expect(
    undoHistory(business, company, giulia, "contact", anna, revoked.id),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  expect(
    await openContactFileDownload(business, company, giulia, anna, fileId, issued.token, root),
  ).toBeUndefined();

  const again = await createContactFileCapability(business, company, giulia, anna, fileId);
  await admin.query(
    `update weft.file_capabilities
        set expires_at = clock_timestamp() - interval '1 second'
      where company_id = $1 and id = $2`,
    [company, again.capabilityId],
  );
  expect(
    await openContactFileDownload(business, company, giulia, anna, fileId, again.token, root),
  ).toBeUndefined();
  const links = await readContactFileCapabilities(business, company, giulia, anna);
  expect(links.map((link) => link.id)).not.toContain(again.capabilityId);
  expect((await readContactFiles(business, company, giulia, anna)).map((row) => row.id)).toContain(
    fileId,
  );
});

it("a revoked session downloads nothing, the same as a missing file", async () => {
  const made = await pdf("sessione.pdf");
  const fileId = await attach(company, giulia, anna, made.file);
  const issued = await createContactFileCapability(business, company, giulia, anna, fileId);
  const second = await openFullSession(database, giulia.id);
  await admin.query(
    `update weft_auth.sessions
        set expires_at = clock_timestamp() - interval '1 second'
      where token = $1`,
    [second],
  );
  const stale: PersonActor = { kind: "user", id: giulia.id, session: second };
  expect(
    await openContactFileDownload(business, company, stale, anna, fileId, issued.token, root),
  ).toBeUndefined();
  expect(
    await openContactFileDownload(
      business,
      company,
      giulia,
      anna,
      randomUUID(),
      issued.token,
      root,
    ),
  ).toBeUndefined();
  const still = await readBody(
    await openContactFileDownload(business, company, giulia, anna, fileId, issued.token, root),
  );
  expect(still?.equals(made.body)).toBe(true);
});

it("removing a file keeps it until retention, and the sweep deletes the bytes in a bounded batch", async () => {
  const shop = await openCompany("marco-scadenza@example.test", "Conserva Esempio");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const ids: string[] = [];
  for (let batch = 0; batch < 10; batch += 1) {
    const wave: string[] = [];
    for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
      const made = await pdf(`lotto-${batch}-${n}.pdf`);
      wave.push(await attach(shop.id, shop.owner, holder, made.file, shop.business));
    }
    for (const id of wave) {
      await removeContactFile(shop.business, shop.id, shop.owner, holder, id);
    }
    ids.push(...wave);
  }
  const lastMade = await pdf("ultimo.pdf");
  const last = await attach(shop.id, shop.owner, holder, lastMade.file, shop.business);
  await removeContactFile(shop.business, shop.id, shop.owner, holder, last);
  ids.push(last);
  expect(ids).toHaveLength(101);
  expect(await liveCount(shop.id, shop.admin)).toBe(0);
  expect(await fileCount(shop.id, shop.admin)).toBe(101);
  await shop.admin.query(
    `update weft.files
          set retain_until = removed_at + interval '1 microsecond'
        where company_id = $1 and removed_at is not null`,
    [shop.id],
  );
  const oldNames: string[] = [];
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (let n = 0; n < 101; n += 1) {
    const name = randomUUID();
    await writeFile(path.join(root, "tmp", name), Buffer.from("%PDF-old\n"));
    await utimes(path.join(root, "tmp", name), past, past);
    oldNames.push(name);
  }
  const fresh = randomUUID();
  await writeFile(path.join(root, "tmp", fresh), Buffer.from("%PDF-fresh\n"));

  await sweepStoredFiles(shop.jobs, shop.id, root);
  const after = new Set(await readdir(path.join(root, "tmp")));
  expect(oldNames.filter((name) => after.has(name))).toHaveLength(1);
  expect(after.has(fresh)).toBe(true);
  expect(await fileCount(shop.id, shop.admin)).toBe(1);
  expect(await objectNames(shop.id)).toHaveLength(1);

  await sweepStoredFiles(shop.jobs, shop.id, root);
  const later = new Set(await readdir(path.join(root, "tmp")));
  expect(oldNames.filter((name) => later.has(name))).toHaveLength(0);
  expect(later.has(fresh)).toBe(true);
  expect(await fileCount(shop.id, shop.admin)).toBe(0);
  expect(await objectNames(shop.id)).toEqual([]);
}, 180_000);

it("undo restores a removed file only while the contents match and the retention window is open", async () => {
  const made = await pdf("scheda.pdf");
  const fileId = await attach(company, giulia, anna, made.file);
  await removeContactFile(business, company, giulia, anna, fileId);
  const removed = await latest(anna, "core.contact.file_removed");
  await undoHistory(business, company, giulia, "contact", anna, removed.id);
  expect((await readContactFiles(business, company, giulia, anna)).map((row) => row.id)).toContain(
    fileId,
  );
  await removeContactFile(business, company, giulia, anna, fileId);
  await admin.query(
    `update weft.files
        set retain_until = removed_at + interval '1 microsecond'
      where company_id = $1 and id = $2`,
    [company, fileId],
  );
  const closed = await latest(anna, "core.contact.file_removed");
  await expect(
    undoHistory(business, company, giulia, "contact", anna, closed.id),
  ).rejects.toMatchObject({ reason: "database" });
  expect(
    (await readContactFiles(business, company, giulia, anna)).map((row) => row.id),
  ).not.toContain(fileId);

  const nota = await pdf("nota.pdf");
  const notaId = await attach(company, giulia, anna, nota.file);
  await admin.query(
    `update weft.files set display_name = 'altro.pdf'
      where company_id = $1 and id = $2`,
    [company, notaId],
  );
  const added = await latest(anna, "core.contact.file_added");
  await expect(
    undoHistory(business, company, giulia, "contact", anna, added.id),
  ).rejects.toMatchObject({ reason: "database" });
  expect(
    (await readContactFiles(business, company, giulia, anna)).find((row) => row.id === notaId)
      ?.displayName,
  ).toBe("altro.pdf");

  const vera = await pdf("vera.pdf");
  const veraId = await attach(company, giulia, anna, vera.file);
  await undoHistory(
    business,
    company,
    giulia,
    "contact",
    anna,
    (await latest(anna, "core.contact.file_added")).id,
  );
  expect(
    (await readContactFiles(business, company, giulia, anna)).map((row) => row.id),
  ).not.toContain(veraId);
});

it("file limits in the database match the constants the browser uses", async () => {
  const limits = await admin.query<{
    max_bytes: string | number;
    max_per_record: number;
    max_per_company: number;
    capability_days: number;
    name_max: number;
    retention_days: number;
    sweep_batch: number;
  }>("select * from weft.file_limits()");
  const row = limits.rows[0];
  expect(String(row?.max_bytes)).toBe(String(FILE_LIMITS.maxBytes));
  expect(row?.max_per_record).toBe(FILE_LIMITS.maxPerRecord);
  expect(row?.max_per_company).toBe(FILE_LIMITS.maxPerCompany);
  expect(row?.capability_days).toBe(FILE_LIMITS.capabilityDays);
  expect(row?.name_max).toBe(FILE_LIMITS.nameMax);
  expect(row?.retention_days).toBe(FILE_LIMITS.retentionDays);
  expect(row?.sweep_batch).toBe(FILE_LIMITS.sweepBatch);

  async function can(role: string, signature: string): Promise<boolean> {
    const result = await admin.query<{ ok: boolean }>(
      "select has_function_privilege($1, $2, 'execute') as ok",
      [role, signature],
    );
    return result.rows[0]?.ok === true;
  }
  const add = "weft.contact_file_add(uuid, uuid, uuid, bytea, bigint, text, text)";
  expect(await can("weft_runtime", add)).toBe(false);
  expect(await can("weft_business", "weft.file_reap(integer)")).toBe(false);
  expect(await can("weft_jobs", "weft.file_reap(integer)")).toBe(true);
  expect(await can("weft_business", "weft.file_limits()")).toBe(true);
  expect(await can("weft_jobs", "weft.contact_file_download(uuid, uuid, bytea)")).toBe(false);
  expect(await can("weft_business", "weft.history_file_state(uuid, uuid)")).toBe(false);
  const table = await admin.query<{ business: boolean; runtime: boolean }>(
    `select has_table_privilege('weft_business', 'weft.files', 'select') as business,
            has_table_privilege('weft_runtime', 'weft.files', 'select') as runtime`,
  );
  expect(table.rows[0]?.business).toBe(false);
  expect(table.rows[0]?.runtime).toBe(false);
  await expect(
    business.query("update weft.files set display_name = display_name"),
  ).rejects.toMatchObject({ code: "42501" });
});
