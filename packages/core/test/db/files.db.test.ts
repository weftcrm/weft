// SPDX-License-Identifier: AGPL-3.0-only
// Files on PostgreSQL (slice S23). Giulia attaches a PDF to Anna; Luca, in the
// other site, sees nothing of that contact or file. Caps and retention run in
// their own databases: one database holds one company. The file root is a
// temporary directory. One retention test sets WEFT_FILE_ROOT only inside
// try/finally, and restores the previous value.

import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  FILE_ADDED_REF,
  FILE_CAPABILITY_CREATED_REF,
  FILE_CAPABILITY_REVOKED_REF,
  FILE_REMOVED_REF,
} from "../../src/files-actions.ts";
import {
  ActionDeniedError,
  ActionFailedError,
  assertUploadRoom,
  attachContactFile,
  BUSINESS_ROLE,
  capabilityTokenHash,
  createContact,
  createContactFileCapability,
  createOwner,
  createPerson,
  createSite,
  enqueuePing,
  FILE_LIMITS,
  FileInputError,
  FileStoreError,
  fileObjectPath,
  issueInstallCode,
  JOBS_ROLE,
  openContactFileDownload,
  type PersonActor,
  performAction,
  RUNTIME_ROLE,
  readContact,
  readContactFileCapabilities,
  readContactFiles,
  readRecordHistory,
  readRoles,
  receiveContactUpload,
  removeContactFile,
  restoreContactFile,
  revokeContactFileCapability,
  runOnce,
  type StoredUpload,
  setPersonRoles,
  setPersonSites,
  sweepStoredFiles,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { underErasureLock } from "./rights-lock.ts";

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
let salesRoleId = "";
const runtimes = new Map<string, pg.Pool>();
const shops: { pools: pg.Pool[]; database: TestDatabase; admin: pg.Client }[] = [];

async function person(id: string, on: TestDatabase = database): Promise<PersonActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(on, id) },
  };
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
  const runtimePool = runtimes.get(companyId);
  if (runtimePool === undefined) throw new Error("fixture has no runtime pool");
  return attachContactFile(runtimePool, pool, companyId, actor, contactId, file, root);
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
  const id = randomUUID();
  runtimes.set(id, shopRuntime);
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
  shops.push({
    pools: [shopRuntime, shopBusiness, shopJobs],
    database: isolated,
    admin: shopAdmin,
  });
  return {
    id,
    owner: made,
    site,
    business: shopBusiness,
    jobs: shopJobs,
    admin: shopAdmin,
    runtime: shopRuntime,
    database: isolated,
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
      where company_id = $1 and removed_at is null and published_at is not null`,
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

async function placeObject(companyId: string, body: Buffer, sha256: Buffer): Promise<void> {
  const dest = fileObjectPath(root, companyId, sha256);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, body);
}

async function stageUnpublished(
  shop: { id: string; runtime: pg.Pool; business: pg.Pool },
  actor: PersonActor,
  contactId: string,
  file: StoredUpload,
): Promise<string> {
  const fileId = randomUUID();
  const uploadId = randomUUID();
  await withCompany(shop.runtime, shop.id, (client) =>
    client.query("select weft.file_upload_store($1, $2, $3, $4)", [
      uploadId,
      file.sha256,
      file.byteSize,
      file.mediaType,
    ]),
  );
  await performAction(shop.business, {
    companyId: shop.id,
    actor,
    via: "web",
    action: FILE_ADDED_REF,
    target: { kind: "contact", id: contactId },
    input: { file: fileId, upload: uploadId, displayName: file.displayName },
  });
  return fileId;
}

async function shopFact(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contact: string,
  action: string,
) {
  const view = await readRecordHistory(pool, companyId, actor, "contact", contact);
  const rows = [...(view?.rows ?? [])].filter((row) => row.action === action);
  rows.sort((left, right) => Date.parse(right.occurredAt) - Date.parse(left.occurredAt));
  const found = rows[0];
  if (found === undefined) throw new Error(`fixture has no ${action} fact`);
  return found;
}

async function pingCount(client: pg.Client, companyId: string): Promise<number> {
  const result = await client.query<{ n: number }>(
    "select count(*)::int as n from weft.pings where company_id = $1",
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
  runtimes.set(company, runtime);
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
  salesRoleId = sales.id;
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
    await shop.admin.end();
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
  const stored = await admin.query<{ hash: string; created_at: Date; expires_at: Date }>(
    `select encode(token_hash, 'hex') as hash, created_at, expires_at
       from weft.file_capabilities where company_id = $1 and id = $2`,
    [company, issued.capabilityId],
  );
  expect(stored.rows[0]?.hash).toBe(capabilityTokenHash(issued.token).toString("hex"));
  const createdAt = new Date(stored.rows[0]?.created_at ?? 0).getTime();
  const expiresAt = new Date(stored.rows[0]?.expires_at ?? 0).getTime();
  expect(Math.abs(expiresAt - createdAt - 7 * 86_400_000)).toBeLessThan(2000);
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

it("files refuse a byte over 8 MB and an 11th file on a contact", async () => {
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
  expect(await readContactFiles(shop.business, shop.id, shop.owner, first)).toHaveLength(
    FILE_LIMITS.maxPerRecord,
  );
}, 180_000);

it("files accept a file of exactly 8 MB, 10 files on a contact and 60 across one site", async () => {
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
  for (let c = 0; c < 5; c += 1) {
    const id = await contactOf(shop.business, shop.id, shop.owner, shop.site, `Cliente ${c + 2}`);
    for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
      const made = await pdf(`altro-${c}-${n}.pdf`);
      await attach(shop.id, shop.owner, id, made.file, shop.business);
    }
  }
  expect(await liveCount(shop.id, shop.admin)).toBe(60);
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
  const stale: PersonActor = {
    kind: "user",
    id: giulia.id,
    credential: { kind: "web" as const, session: second },
  };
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
  const oldLeft = oldNames.filter((name) => after.has(name)).length;
  expect(oldLeft).toBeGreaterThanOrEqual(1);
  expect(oldLeft).toBeLessThan(oldNames.length);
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
    max_active_links: number;
  }>("select * from weft.file_limits()");
  const row = limits.rows[0];
  expect(String(row?.max_bytes)).toBe(String(FILE_LIMITS.maxBytes));
  expect(row?.max_per_record).toBe(FILE_LIMITS.maxPerRecord);
  expect(row?.max_per_company).toBeNull();
  expect(row?.capability_days).toBe(FILE_LIMITS.capabilityDays);
  expect(row?.name_max).toBe(FILE_LIMITS.nameMax);
  expect(row?.retention_days).toBe(FILE_LIMITS.retentionDays);
  expect(row?.sweep_batch).toBe(FILE_LIMITS.sweepBatch);
  expect(row?.max_active_links).toBe(FILE_LIMITS.maxActiveLinks);

  async function can(role: string, signature: string): Promise<boolean> {
    const result = await admin.query<{ ok: boolean }>(
      "select has_function_privilege($1, $2, 'execute') as ok",
      [role, signature],
    );
    return result.rows[0]?.ok === true;
  }
  const add = "weft.contact_file_add(uuid, uuid, uuid, uuid, text)";
  const store = "weft.file_upload_store(uuid, bytea, bigint, text)";
  expect(await can("weft_runtime", add)).toBe(false);
  expect(await can("weft_business", add)).toBe(true);
  expect(await can("weft_runtime", store)).toBe(true);
  expect(await can("weft_business", store)).toBe(false);
  expect(await can("weft_business", "weft.file_reap(integer)")).toBe(false);
  expect(await can("weft_jobs", "weft.file_reap(integer)")).toBe(true);
  expect(await can("weft_business", "weft.file_limits()")).toBe(true);
  expect(await can("weft_jobs", "weft.contact_file_download(uuid, uuid)")).toBe(false);
  expect(await can("weft_business", "weft.contact_file_download(uuid, uuid)")).toBe(true);
  expect(await can("weft_business", "weft.history_file_state(uuid, uuid)")).toBe(false);
  const table = await admin.query<{ business: boolean; runtime: boolean; uploads: boolean }>(
    `select has_table_privilege('weft_business', 'weft.files', 'select') as business,
            has_table_privilege('weft_runtime', 'weft.files', 'select') as runtime,
            has_table_privilege('weft_business', 'weft.file_uploads', 'select') as uploads`,
  );
  expect(table.rows[0]?.business).toBe(false);
  expect(table.rows[0]?.runtime).toBe(false);
  expect(table.rows[0]?.uploads).toBe(false);
  await expect(
    business.query("update weft.files set display_name = display_name"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("retention reaps a file that had an expired link and a file that had a revoked link", async () => {
  const shop = await openCompany("marco-link-scadenza@example.test", "Link Scaduti");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const expiredMade = await pdf("scaduto.pdf");
  const expired = await attach(shop.id, shop.owner, holder, expiredMade.file, shop.business);
  const expiredLink = await createContactFileCapability(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    expired,
  );
  await shop.admin.query(
    `update weft.file_capabilities
        set expires_at = clock_timestamp() - interval '1 second'
      where company_id = $1 and id = $2`,
    [shop.id, expiredLink.capabilityId],
  );
  await removeContactFile(shop.business, shop.id, shop.owner, holder, expired);
  const revokedMade = await pdf("revocato.pdf");
  const revoked = await attach(shop.id, shop.owner, holder, revokedMade.file, shop.business);
  const revokedLink = await createContactFileCapability(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    revoked,
  );
  await revokeContactFileCapability(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    revoked,
    revokedLink.capabilityId,
  );
  await removeContactFile(shop.business, shop.id, shop.owner, holder, revoked);
  await shop.admin.query(
    `update weft.files
        set retain_until = removed_at + interval '1 microsecond'
      where company_id = $1 and id = any($2::uuid[])`,
    [shop.id, [expired, revoked]],
  );
  await sweepStoredFiles(shop.jobs, shop.id, root);
  expect(await fileCount(shop.id, shop.admin)).toBe(0);
  expect(await objectNames(shop.id)).toEqual([]);
});

it("one blocked file does not stop the other file or the ping", async () => {
  const shop = await openCompany("marco-blocco@example.test", "Blocco Esempio");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const freeMade = await pdf("libero.pdf");
  const free = await attach(shop.id, shop.owner, holder, freeMade.file, shop.business);
  const blockedMade = await pdf("bloccato.pdf");
  const blocked = await attach(shop.id, shop.owner, holder, blockedMade.file, shop.business);
  await removeContactFile(shop.business, shop.id, shop.owner, holder, free);
  await removeContactFile(shop.business, shop.id, shop.owner, holder, blocked);
  await shop.admin.query(
    `update weft.files
        set retain_until = removed_at + interval '1 microsecond'
      where company_id = $1`,
    [shop.id],
  );
  await shop.admin.query("create schema weft_fixture");
  await shop.admin.query(
    `create table weft_fixture.file_hold (
       file_id uuid primary key references weft.files (id)
     )`,
  );
  await shop.admin.query("insert into weft_fixture.file_hold (file_id) values ($1)", [blocked]);
  const before = await pingCount(shop.admin, shop.id);
  await enqueuePing(shop.runtime, shop.id);
  await runOnce(shop.jobs, shop.id);
  expect(await pingCount(shop.admin, shop.id)).toBe(before + 1);
  const left = await shop.admin.query<{ id: string }>(
    "select id from weft.files where company_id = $1",
    [shop.id],
  );
  expect(left.rows.map((row) => row.id)).toEqual([blocked]);
});

it("a retention ENOTDIR does not stop the ping", async () => {
  const shop = await openCompany("marco-enotdir@example.test", "Cartella Esempio");
  const trap = await mkdtemp(path.join(tmpdir(), "weft-s23-root-"));
  await writeFile(path.join(trap, "tmp"), "not-a-directory");
  const previous = process.env.WEFT_FILE_ROOT;
  const seen: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    seen.push(args);
  };
  try {
    process.env.WEFT_FILE_ROOT = trap;
    const before = await pingCount(shop.admin, shop.id);
    await enqueuePing(shop.runtime, shop.id);
    await runOnce(shop.jobs, shop.id);
    expect(await pingCount(shop.admin, shop.id)).toBe(before + 1);
    expect(seen.some((args) => args[0] === "weft worker: file retention could not finish")).toBe(
      true,
    );
  } finally {
    console.error = original;
    if (previous === undefined) delete process.env.WEFT_FILE_ROOT;
    else process.env.WEFT_FILE_ROOT = previous;
    await rm(trap, { recursive: true, force: true });
  }
});

it("a hidden contact and a missing contact are the same denial for every file action", async () => {
  const saved = await admin.query<{ id: string; scope: string }>(
    `select id, scope from weft.role_grants
      where role_id = $1 and resource = 'contact' and operation in ('read', 'update')`,
    [salesRoleId],
  );
  await admin.query(
    `update weft.role_grants set scope = 'all'
      where role_id = $1 and resource = 'contact' and operation = 'update'`,
    [salesRoleId],
  );
  await admin.query(
    `update weft.role_grants set scope = 'site'
      where role_id = $1 and resource = 'contact' and operation = 'read'`,
    [salesRoleId],
  );
  try {
    const secretMade = await pdf("segreto.pdf");
    const secret = await attach(company, luca, paolo, secretMade.file);
    const missing = randomUUID();
    const filesBefore = await fileCount(company);
    const capsBefore = await admin.query<{ n: number }>(
      "select count(*)::int as n from weft.file_capabilities where company_id = $1",
      [company],
    );
    const factsBefore = await admin.query<{ n: number }>(
      `select count(*)::int as n from weft.audit_facts
        where company_id = $1 and outcome = 'succeeded' and target_id = $2
          and action_id like 'core.contact.file%'`,
      [company, paolo],
    );
    async function sameDenial(
      hidden: () => Promise<unknown>,
      absent: () => Promise<unknown>,
    ): Promise<void> {
      const left = await hidden().then(
        () => null,
        (error: unknown) => error,
      );
      const right = await absent().then(
        () => null,
        (error: unknown) => error,
      );
      expect(left).toBeInstanceOf(ActionDeniedError);
      expect(right).toBeInstanceOf(ActionDeniedError);
      const denied = left as ActionDeniedError;
      const other = right as ActionDeniedError;
      expect(denied.reason).toBe("database");
      expect(other.reason).toBe("database");
      expect(denied.message).toBe(other.message);
      expect(denied.message.includes(paolo)).toBe(false);
      expect(denied.message.includes(missing)).toBe(false);
      expect(denied.message).toBe(
        `denied action ${denied.action}: the registry of the database does not admit the call`,
      );
    }
    const hiddenUpload = await pdf("nascosto.pdf");
    const missingUpload = await pdf("assente.pdf");
    await sameDenial(
      () => assertUploadRoom(business, company, luca, anna),
      () => assertUploadRoom(business, company, luca, missing),
    );
    await sameDenial(
      () => attach(company, giulia, paolo, hiddenUpload.file),
      () => attach(company, giulia, missing, missingUpload.file),
    );
    await sameDenial(
      () => removeContactFile(business, company, giulia, paolo, secret),
      () => removeContactFile(business, company, giulia, missing, secret),
    );
    await sameDenial(
      () => createContactFileCapability(business, company, giulia, paolo, secret),
      () => createContactFileCapability(business, company, giulia, missing, secret),
    );
    const issued = await createContactFileCapability(business, company, luca, paolo, secret);
    await sameDenial(
      () =>
        revokeContactFileCapability(business, company, giulia, paolo, secret, issued.capabilityId),
      () =>
        revokeContactFileCapability(
          business,
          company,
          giulia,
          missing,
          secret,
          issued.capabilityId,
        ),
    );
    expect(await readContactFiles(business, company, giulia, paolo)).toEqual([]);
    expect(await readContactFiles(business, company, giulia, missing)).toEqual([]);
    expect(await fileCount(company)).toBe(filesBefore);
    const capsAfter = await admin.query<{ n: number }>(
      "select count(*)::int as n from weft.file_capabilities where company_id = $1",
      [company],
    );
    expect(capsAfter.rows[0]?.n).toBe((capsBefore.rows[0]?.n ?? 0) + 1);
    const factsAfter = await admin.query<{ n: number }>(
      `select count(*)::int as n from weft.audit_facts
        where company_id = $1 and outcome = 'succeeded' and target_id = $2
          and action_id like 'core.contact.file%'`,
      [company, paolo],
    );
    expect(factsAfter.rows[0]?.n).toBe((factsBefore.rows[0]?.n ?? 0) + 1);
    for (const name of [
      "contact_file_add",
      "contact_file_remove",
      "contact_file_restore",
      "contact_file_capability_create",
      "contact_file_capability_revoke",
    ]) {
      const def = await admin.query<{ body: string }>(
        `select pg_get_functiondef(p.oid) as body
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'weft' and p.proname = $1`,
        [name],
      );
      const body = def.rows[0]?.body ?? "";
      const readable = body.indexOf("file_contact_readable");
      const team = body.indexOf("team_effect");
      expect(readable).toBeGreaterThanOrEqual(0);
      expect(body.indexOf("lock_team")).toBeLessThan(readable);
      expect(team).toBeGreaterThan(readable);
    }
    expect(FILE_REMOVED_REF.endsWith("@1")).toBe(true);
    expect(FILE_CAPABILITY_CREATED_REF.endsWith("@1")).toBe(true);
    expect(FILE_CAPABILITY_REVOKED_REF.endsWith("@1")).toBe(true);
  } finally {
    for (const row of saved.rows) {
      await admin.query("update weft.role_grants set scope = $2 where id = $1", [
        row.id,
        row.scope,
      ]);
    }
  }
});

it("a file row only points at a stored upload", async () => {
  const shop = await openCompany("marco-ricevuta@example.test", "Ricevuta Esempio");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const made = await pdf("scontrino.pdf");
  const before = await fileCount(shop.id, shop.admin);
  const forged = await performAction(shop.business, {
    companyId: shop.id,
    actor: shop.owner,
    via: "web",
    action: FILE_ADDED_REF,
    target: { kind: "contact", id: holder },
    input: {
      file: randomUUID(),
      upload: randomUUID(),
      displayName: made.file.displayName,
    },
  }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(forged).toBeInstanceOf(ActionFailedError);
  expect((forged as ActionFailedError).cause).toMatchObject({ code: "22023", message: "file" });
  expect(await fileCount(shop.id, shop.admin)).toBe(before);
  const uploadId = randomUUID();
  const fileId = randomUUID();
  await withCompany(shop.runtime, shop.id, (client) =>
    client.query("select weft.file_upload_store($1, $2, $3, $4)", [
      uploadId,
      made.file.sha256,
      made.file.byteSize,
      made.file.mediaType,
    ]),
  );
  await performAction(shop.business, {
    companyId: shop.id,
    actor: shop.owner,
    via: "web",
    action: FILE_ADDED_REF,
    target: { kind: "contact", id: holder },
    input: { file: fileId, upload: uploadId, displayName: made.file.displayName },
  });
  const again = await performAction(shop.business, {
    companyId: shop.id,
    actor: shop.owner,
    via: "web",
    action: FILE_ADDED_REF,
    target: { kind: "contact", id: holder },
    input: {
      file: randomUUID(),
      upload: uploadId,
      displayName: made.file.displayName,
    },
  }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(again).toBeInstanceOf(ActionFailedError);
  expect((again as ActionFailedError).cause).toMatchObject({ code: "22023", message: "file" });
  const rows = await shop.admin.query<{ n: number }>(
    "select count(*)::int as n from weft.files where company_id = $1",
    [shop.id],
  );
  expect(rows.rows[0]?.n).toBe(1);
  await expect(
    shop.business.query("select weft.file_upload_store($1, $2, $3, $4)", [
      randomUUID(),
      made.file.sha256,
      made.file.byteSize,
      made.file.mediaType,
    ]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(shop.business.query("select id from weft.file_uploads")).rejects.toMatchObject({
    code: "42501",
  });
});

// Shared-runner CI duration reached 4333 ms.
it("an unpublished file stays hidden and outside the quota until its bytes are published", async () => {
  const shop = await openCompany("marco-bozza@example.test", "Bozza Esempio");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const hidden = await pdf("nascosto.pdf");
  const hiddenId = await stageUnpublished(shop, shop.owner, holder, hidden.file);
  expect(await readContactFiles(shop.business, shop.id, shop.owner, holder)).toEqual([]);
  expect(await liveCount(shop.id, shop.admin)).toBe(0);
  const history = () => readRecordHistory(shop.business, shop.id, shop.owner, "contact", holder);
  expect((await history())?.rows.some((fact) => fact.action === "core.contact.file_added")).toBe(
    false,
  );
  await placeObject(shop.id, hidden.body, hidden.file.sha256);
  await sweepStoredFiles(shop.jobs, shop.id, root);
  expect(
    (await readContactFiles(shop.business, shop.id, shop.owner, holder)).map((row) => row.id),
  ).toEqual([hiddenId]);
  expect(await liveCount(shop.id, shop.admin)).toBe(1);
  expect(
    (await shopFact(shop.business, shop.id, shop.owner, holder, "core.contact.file_added")).canUndo,
  ).toBe(true);

  const stale = await pdf("vecchio.pdf");
  const staleId = await stageUnpublished(shop, shop.owner, holder, stale.file);
  await shop.admin.query(
    `update weft.files
        set added_at = clock_timestamp() - interval '2 hours'
      where company_id = $1 and id = $2`,
    [shop.id, staleId],
  );
  await sweepStoredFiles(shop.jobs, shop.id, root);
  const staleRows = await shop.admin.query(
    "select id from weft.files where company_id = $1 and id = $2",
    [shop.id, staleId],
  );
  expect(staleRows.rowCount).toBe(0);
  expect(
    (await history())?.rows.filter((fact) => fact.action === "core.contact.file_added"),
  ).toHaveLength(1);
  const successful = await shop.admin.query(
    "select id from weft.audit_facts where target_id = $1 and action_id = 'core.contact.file_added' and outcome = 'succeeded'",
    [holder],
  );
  expect(successful.rowCount).toBe(1);
  expect(await liveCount(shop.id, shop.admin)).toBe(1);

  const other = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente due");
  const pendingMade = await pdf("in-attesa.pdf");
  const pending = await stageUnpublished(shop, shop.owner, other, pendingMade.file);
  for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
    const made = await pdf(`pieno-${n}.pdf`);
    await attach(shop.id, shop.owner, other, made.file, shop.business);
  }
  expect(await liveCount(shop.id, shop.admin)).toBe(1 + FILE_LIMITS.maxPerRecord);
  await placeObject(shop.id, pendingMade.body, pendingMade.file.sha256);
  await sweepStoredFiles(shop.jobs, shop.id, root);
  const pendingRows = await shop.admin.query(
    "select id from weft.files where company_id = $1 and id = $2",
    [shop.id, pending],
  );
  expect(pendingRows.rowCount).toBe(0);
  expect(
    (await readContactFiles(shop.business, shop.id, shop.owner, other)).map((row) => row.id),
  ).toHaveLength(FILE_LIMITS.maxPerRecord);
}, 15_000);

it("a download asks for twenty hashes and never the token", async () => {
  const ident = await admin.query<{ args: string; body: string }>(
    `select pg_get_function_identity_arguments(p.oid) as args,
            pg_get_functiondef(p.oid) as body
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'weft' and p.proname = 'contact_file_download'`,
  );
  expect(ident.rows[0]?.args).toBe("p_contact uuid, p_file uuid");
  expect(ident.rows[0]?.body.includes("p_token_hash")).toBe(false);
  expect(ident.rows[0]?.body.includes("generate_series(1, 20)")).toBe(true);
  const made = await pdf("hash.pdf");
  const fileId = await attach(company, giulia, anna, made.file);
  const issued = await createContactFileCapability(business, company, giulia, anna, fileId);
  const got = await readBody(
    await openContactFileDownload(business, company, giulia, anna, fileId, issued.token, root),
  );
  expect(got?.equals(made.body)).toBe(true);
  expect(
    await openContactFileDownload(business, company, giulia, anna, fileId, "not-the-token", root),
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
});

it("undo of a removal does not revive the link and a later removal is a new revision", async () => {
  const shop = await openCompany("marco-revisione@example.test", "Revisione Esempio");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const made = await pdf("revisione.pdf");
  const fileId = await attach(shop.id, shop.owner, holder, made.file, shop.business);
  const issued = await createContactFileCapability(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    fileId,
  );
  const got = await readBody(
    await openContactFileDownload(
      shop.business,
      shop.id,
      shop.owner,
      holder,
      fileId,
      issued.token,
      root,
    ),
  );
  expect(got?.equals(made.body)).toBe(true);
  await removeContactFile(shop.business, shop.id, shop.owner, holder, fileId);
  const first = await shopFact(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    "core.contact.file_removed",
  );
  await undoHistory(shop.business, shop.id, shop.owner, "contact", holder, first.id);
  expect(
    (await readContactFiles(shop.business, shop.id, shop.owner, holder)).map((row) => row.id),
  ).toContain(fileId);
  expect(
    await openContactFileDownload(
      shop.business,
      shop.id,
      shop.owner,
      holder,
      fileId,
      issued.token,
      root,
    ),
  ).toBeUndefined();
  await removeContactFile(shop.business, shop.id, shop.owner, holder, fileId);
  await expect(
    undoHistory(shop.business, shop.id, shop.owner, "contact", holder, first.id),
  ).rejects.toMatchObject({ reason: "database" });
  expect(
    (await readContactFiles(shop.business, shop.id, shop.owner, holder)).map((row) => row.id),
  ).not.toContain(fileId);
});

it("twenty links then refuse, newest first, and closed links are pruned", async () => {
  const shop = await openCompany("marco-venti@example.test", "Venti Link");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const made = await pdf("venti.pdf");
  const fileId = await attach(shop.id, shop.owner, holder, made.file, shop.business);
  const ids: string[] = [];
  for (let n = 0; n < FILE_LIMITS.maxActiveLinks; n += 1) {
    const issued = await createContactFileCapability(
      shop.business,
      shop.id,
      shop.owner,
      holder,
      fileId,
    );
    ids.push(issued.capabilityId);
  }
  const another = await pdf("secondo.pdf");
  const secondId = await attach(shop.id, shop.owner, holder, another.file, shop.business);
  const second = await createContactFileCapability(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    secondId,
  );
  ids.push(second.capabilityId);
  const refused = await createContactFileCapability(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    fileId,
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(refused).toBeInstanceOf(FileInputError);
  expect(refused).toMatchObject({ problem: "links", message: "file_links" });
  const listed = await readContactFileCapabilities(shop.business, shop.id, shop.owner, holder);
  expect(listed).toHaveLength(FILE_LIMITS.maxActiveLinks + 1);
  expect(listed.map((link) => link.id)).toEqual([...ids].reverse());
  expect(listed[0]?.fileId).toBe(secondId);
  const oldest = ids[0];
  if (oldest === undefined) throw new Error("fixture has no link");
  await revokeContactFileCapability(shop.business, shop.id, shop.owner, holder, fileId, oldest);
  const next = await createContactFileCapability(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    fileId,
  );
  const closed = await shop.admin.query<{ n: number }>(
    `select count(*)::int as n from weft.file_capabilities
      where company_id = $1 and file_id = $2 and revoked_at is not null`,
    [shop.id, fileId],
  );
  expect(closed.rows[0]?.n).toBe(0);
  expect(
    (await readContactFileCapabilities(shop.business, shop.id, shop.owner, holder)).map(
      (link) => link.id,
    ),
  ).toContain(next.capabilityId);
});

it("a store error and a full contact are controlled refusals", async () => {
  const trap = path.join(root, `trap-${randomUUID()}`);
  await writeFile(trap, "not-a-directory");
  await expect(
    receiveContactUpload((async function* () {})(), "multipart/form-data; boundary=weftS23bound", {
      root: trap,
    }),
  ).rejects.toBeInstanceOf(FileStoreError);
  const shop = await openCompany("marco-pieno@example.test", "Pieno Esempio");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Cliente uno");
  const ids: string[] = [];
  for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
    const made = await pdf(`pieno-${n}.pdf`);
    ids.push(await attach(shop.id, shop.owner, holder, made.file, shop.business));
  }
  const first = ids[0];
  if (first === undefined) throw new Error("fixture has no file");
  await removeContactFile(shop.business, shop.id, shop.owner, holder, first);
  const removed = await shopFact(
    shop.business,
    shop.id,
    shop.owner,
    holder,
    "core.contact.file_removed",
  );
  const replacement = await pdf("sostituto.pdf");
  await attach(shop.id, shop.owner, holder, replacement.file, shop.business);
  const denied = await undoHistory(
    shop.business,
    shop.id,
    shop.owner,
    "contact",
    holder,
    removed.id,
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(denied).toBeInstanceOf(ActionDeniedError);
  expect(denied).toMatchObject({ reason: "database" });
  expect(
    (await readContactFiles(shop.business, shop.id, shop.owner, holder)).map((row) => row.id),
  ).not.toContain(first);
});

async function waitingFor(client: pg.Client, query: string): Promise<boolean> {
  const result = await client.query<{ waiting: boolean }>(
    `select exists (
       select from pg_stat_activity where datname = current_database()
         and wait_event = 'advisory' and query = $1
     ) as waiting`,
    [query],
  );
  return result.rows[0]?.waiting === true;
}

it("rechecks the read grant removed while a file change waits for the team lock", async () => {
  const made = await pdf("permesso.pdf");
  const file = await attach(company, giulia, anna, made.file);
  const blocker = await database.connect("admin");
  const grants = await admin.query<{ id: string; fields: string[] }>(
    "select id, fields from weft.role_grants where role_id = $1 and resource = 'contact' and operation = 'read'",
    [salesRoleId],
  );
  let mutation: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    mutation = createContactFileCapability(business, company, giulia, anna, file).catch(
      (error: unknown) => error,
    );
    await expect
      .poll(() =>
        waitingFor(
          admin,
          "select weft.contact_file_capability_create($1, $2, $3, $4, $5) as previous",
        ),
      )
      .toBe(true);
    await blocker.query(
      "update weft.role_grants set fields = array_remove(fields, 'files') where id = any($1::uuid[])",
      [grants.rows.map((grant) => grant.id)],
    );
    await blocker.query("commit");
    expect(await mutation).toMatchObject({ name: "ActionDeniedError", reason: "database" });
    const links = await readContactFileCapabilities(business, company, owner, anna);
    expect(links.some((link) => link.fileId === file)).toBe(false);
  } finally {
    await blocker.query("rollback");
    await mutation;
    for (const grant of grants.rows) {
      await admin.query("update weft.role_grants set fields = $2 where id = $1", [
        grant.id,
        grant.fields,
      ]);
    }
    await blocker.end();
  }
});

function instrumentRuntime(
  shop: Awaited<ReturnType<typeof openCompany>>,
  intercept: (query: unknown, run: () => Promise<unknown>) => Promise<unknown>,
): pg.Pool {
  const pool = new pg.Pool({ connectionString: shop.database.urlFor(RUNTIME_ROLE) });
  pool.on("connect", (client: pg.PoolClient) => {
    client.query = new Proxy(client.query, {
      apply(query, target, args) {
        return intercept(args[0], () => Reflect.apply(query, target, args));
      },
    });
  });
  return pool;
}

it("a failed same-content publish cannot remove another attachment's bytes", async () => {
  const shop = await openCompany("shared-publish@example.test", "Shared bytes");
  const full = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Full contact");
  const open = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Open contact");
  for (let n = 0; n < FILE_LIMITS.maxPerRecord; n += 1) {
    await attach(shop.id, shop.owner, full, (await pdf(`fill-${n}.pdf`)).file, shop.business);
  }
  const made = await pdf("shared.pdf");
  const copied = await pdf("shared-again.pdf");
  await writeFile(copied.file.tempPath, made.body);
  const duplicate = { ...made.file, tempPath: copied.file.tempPath };
  let arrived = () => {};
  let resume = () => {};
  const reached = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const permission = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const paused = instrumentRuntime(shop, async (query, run) => {
    if (query === "select weft.file_publish($1)") {
      arrived();
      await permission;
    }
    return run();
  });
  const denied = attachContactFile(
    paused,
    shop.business,
    shop.id,
    shop.owner,
    full,
    made.file,
    root,
  ).catch((error: unknown) => error);
  let survives: Promise<string> | undefined;
  try {
    await reached;
    let published = false;
    survives = attach(shop.id, shop.owner, open, duplicate, shop.business).then((id) => {
      published = true;
      return id;
    });
    void survives.catch(() => undefined);
    await expect
      .poll(
        async () =>
          published ||
          (await waitingFor(
            shop.admin,
            "select weft.contact_file_add($1, $2, $3, $4, $5) as previous",
          )),
      )
      .toBe(true);
    resume();
    expect(await denied).toMatchObject({ problem: "too_many" });
    const id = await survives;
    await sweepStoredFiles(shop.jobs, shop.id, root);
    const link = await createContactFileCapability(shop.business, shop.id, shop.owner, open, id);
    const download = await openContactFileDownload(
      shop.business,
      shop.id,
      shop.owner,
      open,
      id,
      link.token,
      root,
    );
    expect(await readBody(download)).toEqual(made.body);
  } finally {
    resume();
    await Promise.allSettled([denied, survives]);
    await paused.end();
  }
});

it("a lost response after a publish commit leaves the attachment and bytes intact", async () => {
  const shop = await openCompany("lost-publish@example.test", "Lost response");
  const contact = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Contact");
  const made = await pdf("committed.pdf");
  let dropReply = false;
  const lossy = instrumentRuntime(shop, async (query, run) => {
    const result = await run();
    if (query === "select weft.file_publish($1)") dropReply = true;
    if (query === "commit" && dropReply) {
      dropReply = false;
      throw new Error("the commit response was lost");
    }
    return result;
  });
  try {
    await expect(
      attachContactFile(lossy, shop.business, shop.id, shop.owner, contact, made.file, root),
    ).rejects.toBeInstanceOf(FileStoreError);
    await sweepStoredFiles(shop.jobs, shop.id, root);
    const [row] = await readContactFiles(shop.business, shop.id, shop.owner, contact);
    if (!row) throw new Error("the published row disappeared");
    const link = await createContactFileCapability(
      shop.business,
      shop.id,
      shop.owner,
      contact,
      row.id,
    );
    expect(
      await readBody(
        await openContactFileDownload(
          shop.business,
          shop.id,
          shop.owner,
          contact,
          row.id,
          link.token,
          root,
        ),
      ),
    ).toEqual(made.body);
  } finally {
    await lossy.end();
  }
});

it("restore and publish contend for the last slot of a contact", async () => {
  const shop = await openCompany("quota-race@example.test", "Quota race");
  const contact = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Contact");
  const removed = await attach(
    shop.id,
    shop.owner,
    contact,
    (await pdf("removed.pdf")).file,
    shop.business,
  );
  await removeContactFile(shop.business, shop.id, shop.owner, contact, removed);
  for (let n = 0; n < FILE_LIMITS.maxPerRecord - 1; n += 1) {
    await attach(
      shop.id,
      shop.owner,
      contact,
      (await pdf(`existing-${n}.pdf`)).file,
      shop.business,
    );
  }
  const blocker = await shop.database.connect("admin");
  let restore: Promise<unknown> | undefined;
  let publish: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.file_lock_quota($1, $2)", [shop.id, contact]);
    const staged = await pdf("last.pdf");
    publish = attach(shop.id, shop.owner, contact, staged.file, shop.business).catch(
      (error: unknown) => error,
    );
    await expect.poll(() => waitingFor(shop.admin, "select weft.file_publish($1)")).toBe(true);
    restore = restoreContactFile(shop.business, shop.id, shop.owner, contact, removed).catch(
      (error: unknown) => error,
    );
    await expect
      .poll(() =>
        waitingFor(shop.admin, "select weft.contact_file_restore($1, $2, $3) as previous"),
      )
      .toBe(true);
    await blocker.query("commit");
    expect(await publish).toEqual(expect.any(String));
    expect(await restore).toMatchObject({ problem: "too_many" });
    expect(await liveCount(shop.id, shop.admin)).toBe(FILE_LIMITS.maxPerRecord);
  } finally {
    await blocker.query("rollback");
    await Promise.allSettled([publish, restore]);
    await blocker.end();
  }
});

it("a replaced company directory cannot redirect reads, writes or retention", async () => {
  const shop = await openCompany("storage-parent@example.test", "Storage parent");
  const contact = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Contact");
  const stored = await pdf("guarded.pdf");
  const file = await attach(shop.id, shop.owner, contact, stored.file, shop.business);
  const link = await createContactFileCapability(shop.business, shop.id, shop.owner, contact, file);
  const outside = await mkdtemp(path.join(root, "s23-outside-"));
  const companyDir = path.join(root, shop.id);
  const object = path.join(outside, stored.file.sha256.toString("hex"));
  await rename(companyDir, `${companyDir}.saved`);
  await writeFile(object, stored.body);
  await symlink(outside, companyDir, "dir");
  expect(
    await openContactFileDownload(
      shop.business,
      shop.id,
      shop.owner,
      contact,
      file,
      link.token,
      root,
    ),
  ).toBeUndefined();
  const unwritten = await pdf("blocked.pdf");
  await expect(
    attach(shop.id, shop.owner, contact, unwritten.file, shop.business),
  ).rejects.toBeInstanceOf(FileStoreError);
  await removeContactFile(shop.business, shop.id, shop.owner, contact, file);
  await shop.admin.query(
    "update weft.files set retain_until = removed_at + interval '1 microsecond' where id = $1",
    [file],
  );
  await expect(sweepStoredFiles(shop.jobs, shop.id, root)).rejects.toBeInstanceOf(FileStoreError);
  expect(await readdir(outside)).toEqual([path.basename(object)]);
  expect(await readFile(object)).toEqual(stored.body);
});

it("retention backs off a broken object and removes healthy bytes in the same pass", async () => {
  const shop = await openCompany("object-isolation@example.test", "Object isolation");
  const contact = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Contact");
  const broken = await pdf("broken.pdf");
  const healthy = await pdf("healthy.pdf");
  for (const stored of [broken, healthy]) {
    const id = await attach(shop.id, shop.owner, contact, stored.file, shop.business);
    await removeContactFile(shop.business, shop.id, shop.owner, contact, id);
  }
  await shop.admin.query(
    "update weft.files set retain_until = removed_at + interval '1 microsecond'",
  );
  const brokenPath = fileObjectPath(root, shop.id, broken.file.sha256);
  const healthyPath = fileObjectPath(root, shop.id, healthy.file.sha256);
  await rm(brokenPath);
  await mkdir(brokenPath);
  // Put the broken digest first, including on the previous UUID-ordered queue.
  await shop.admin.query(
    `insert into weft.file_byte_drops (company_id, id, sha256)
     values ($1, '00000000-0000-4000-8000-000000000001', $2)`,
    [shop.id, broken.file.sha256],
  );
  await expect(sweepStoredFiles(shop.jobs, shop.id, root)).rejects.toBeInstanceOf(FileStoreError);
  await expect(readFile(healthyPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fileCount(shop.id, shop.admin)).toBe(0);
  const queue = await shop.admin.query(
    "select sha256, retry_after > now() as delayed from weft.file_byte_drops",
  );
  expect(queue.rows).toEqual([{ sha256: broken.file.sha256, delayed: true }]);
  await expect(sweepStoredFiles(shop.jobs, shop.id, root)).resolves.toBeUndefined();
});

it("keeps a short-lived publication until the continuous archive reads it", async () => {
  const shop = await openCompany("archive@example.test", "Archive");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Contact");
  const made = await pdf("short.pdf");
  const object = fileObjectPath(root, shop.id, made.file.sha256);
  const hold = path.join(root, shop.id, ".archive");
  const previous = process.env.WEFT_HOLD_PUBLICATIONS;
  process.env.WEFT_HOLD_PUBLICATIONS = "1";
  try {
    const refused = await pdf("missing-handoff.pdf");
    await expect(
      attach(shop.id, shop.owner, holder, refused.file, shop.business),
    ).rejects.toThrow();
    expect(await liveCount(shop.id, shop.admin)).toBe(0);
    await mkdir(hold, { recursive: true });
    const id = await attach(shop.id, shop.owner, holder, made.file, shop.business);
    await removeContactFile(shop.business, shop.id, shop.owner, holder, id);
    await shop.admin.query(
      "update weft.files set retain_until = removed_at + interval '1 microsecond'",
    );
    await sweepStoredFiles(shop.jobs, shop.id, root);
    await expect(readFile(object)).rejects.toMatchObject({ code: "ENOENT" });
    const files = await readdir(hold);
    expect(files).toHaveLength(1);
    expect(files[0]?.split(".")[0]).toBe(made.file.sha256.toString("hex"));
    expect(await readFile(path.join(hold, files[0] ?? ""))).toEqual(made.body);
  } finally {
    if (previous === undefined) delete process.env.WEFT_HOLD_PUBLICATIONS;
    else process.env.WEFT_HOLD_PUBLICATIONS = previous;
  }
});

it("takes the team lock before pruning, reaping or abandoning files", async () => {
  const shop = await openCompany("sweep@example.test", "Sweep");
  const holder = await contactOf(shop.business, shop.id, shop.owner, shop.site, "Holder");
  const made = await pdf("removed.pdf");
  const file = await attach(shop.id, shop.owner, holder, made.file, shop.business);
  const link = await createContactFileCapability(shop.business, shop.id, shop.owner, holder, file);
  await removeContactFile(shop.business, shop.id, shop.owner, holder, file);
  await shop.admin.query(
    "update weft.files set retain_until=removed_at+interval '1 microsecond' where id=$1",
    [file],
  );
  const draft = await stageUnpublished(shop, shop.owner, holder, (await pdf("draft.pdf")).file);
  const job = (sql: string, params: string[] = []) =>
    underErasureLock(
      shop.admin,
      shop.id,
      holder,
      () => withCompany(shop.jobs, shop.id, (c) => c.query(sql, params)),
      async () => {
        expect(
          (
            await shop.admin.query("select id from weft.files where id=$1 for update nowait", [
              draft,
            ])
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await shop.admin.query(
              "select id from weft.file_capabilities where id=$1 for update nowait",
              [link.capabilityId],
            )
          ).rowCount,
        ).toBe(1);
        expect(
          (
            await shop.admin.query("select id from weft.files where id=$1 for update nowait", [
              file,
            ])
          ).rowCount,
        ).toBe(1);
      },
    );
  await job("select weft.file_prune_uploads(10)");
  await job("select weft.file_prune_capabilities(10)");
  await job("select weft.file_publish_hold($1)", [draft]);
  expect((await job("select weft.file_reap(10)")).rowCount).toBe(1);
  await underErasureLock(
    shop.admin,
    shop.id,
    holder,
    () => withCompany(shop.jobs, shop.id, (c) => c.query("select weft.file_abandon($1)", [draft])),
    async () => {
      expect(
        (await shop.admin.query("select id from weft.files where id=$1 for update nowait", [draft]))
          .rowCount,
      ).toBe(1);
    },
  );
  expect(await fileCount(shop.id, shop.admin)).toBe(0);
  const ready = await pdf("ready.pdf");
  const staged = await stageUnpublished(shop, shop.owner, holder, ready.file);
  await placeObject(shop.id, ready.body, ready.file.sha256);
  await underErasureLock(
    shop.admin,
    shop.id,
    holder,
    () => withCompany(shop.jobs, shop.id, (c) => c.query("select weft.file_publish($1)", [staged])),
    async () => {
      expect(
        (
          await shop.admin.query("select id from weft.files where id=$1 for update nowait", [
            staged,
          ])
        ).rowCount,
      ).toBe(1);
    },
  );
  expect(await liveCount(shop.id, shop.admin)).toBe(1);
});
