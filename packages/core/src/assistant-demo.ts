// SPDX-License-Identifier: AGPL-3.0-only
// Only loaded by the fixture command. No credential leaves this disposable database.
import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { createContact } from "./contacts.ts";
import { loadFixture } from "./fixture.ts";
import { readRecordHistory } from "./history.ts";
import { createOwner, issueInstallCode } from "./owner.ts";
import { ASSISTANT_ROLE, BUSINESS_ROLE, RUNTIME_ROLE } from "./roles.ts";
import { createSite } from "./team.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "./testing.ts";

export async function fixtureCredential(
  admin: pg.ClientBase,
  company: string,
  id: string,
  level: "read" | "write" = "write",
  kind: "access" | "key" = "access",
) {
  const connection = randomUUID();
  const token = (kind === "key" ? "wfk_" : "wfa_") + randomBytes(32).toString("base64url");
  await admin.query(
    `with created as (
    insert into weft.assistant_connections(company_id,id,person,label,kind,level,credential_version,generation,expires_at)
      select $1,$2,u.id,'Demo',$4,$5,u.credential_version,f.assistant_generation,now()+case when $4='key' then interval '720 hours' else interval '2160 hours' end
      from weft_auth.users u join weft_auth.two_factors f on f.user_id=u.id cross join (select set_config('weft.company_id',$1::uuid::text,true)) tenant
      where u.id=$3 returning id
    )
    insert into weft.assistant_tokens(company_id,connection,token_hash,audience,expires_at)
      select $1,id,sha256(convert_to($6,'UTF8')),'mcp',now()+interval '1 hour' from created`,
    [company, connection, id, kind, level, token],
  );
  const actor: PersonActor = { kind: "user", id, credential: { kind: "assistant", token } };
  return { actor, connection, token };
}

export async function assistantFixture(db: TestDatabase) {
  const company = randomUUID();
  const runtime = db.pool(RUNTIME_ROLE);
  const business = db.pool(BUSINESS_ROLE);
  const assistant = db.pool(ASSISTANT_ROLE);
  const admin = await db.connect("admin");
  await loadFixture(runtime, company);
  const code = await issueInstallCode(runtime, company);
  const id = await createOwner(
    runtime,
    company,
    { code, name: "Demo Owner", email: "owner@example.test" },
    async () => "fixture",
  );
  const web: WebActor = {
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  };
  const siteId = await createSite(business, company, web, "Demo");
  const enabled = await admin.query("select assistants_enabled from weft.companies");
  if (enabled.rows[0].assistants_enabled !== false) throw new Error("Expected delegation disabled");
  await admin.query("update weft.companies set assistants_enabled=true");
  await admin.query("update weft.roles set assistants_allowed=true where ready_key='owner'");
  const grant = await fixtureCredential(admin, company, id);
  const contact = await createContact(assistant, company, grant.actor, {
    name: "Demo Contact",
    siteId,
    source: "walk_in",
    kind: "person",
  });
  return { company, runtime, business, assistant, admin, web, siteId, contact, ...grant };
}

export async function assistantDemo() {
  const db = await createTestDatabase();
  try {
    const { company, business, web, contact } = await assistantFixture(db);
    const history = await readRecordHistory(business, company, web, "contact", contact);
    const entry = history?.rows[0];
    if (entry?.actorName !== "Demo Owner" || entry.assistantLabel !== "Demo")
      throw new Error("Expected a delegated contact creation");
    return `Assistant of ${entry.actorName} (${entry.assistantLabel})`;
  } finally {
    await db.drop();
  }
}
