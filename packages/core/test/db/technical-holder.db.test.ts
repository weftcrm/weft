// SPDX-License-Identifier: AGPL-3.0-only
// The technical holder of a restored copy is never a person, and while the copy
// is under review nobody comes back through the ordinary team pages.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BUSINESS_ROLE,
  createPerson,
  deactivatePerson,
  MIGRATOR_ROLE,
  RUNTIME_ROLE,
  reactivatePerson,
  readRoles,
  readTeam,
  readTeamAccess,
  resetSecondFactor,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import { lockedAccounts } from "../../src/lockout.ts";
import { createOwner, issueInstallCode } from "../../src/owner.ts";
import { setPhase } from "../../src/recovery-review.ts";
import {
  createTestDatabase,
  openFullSession,
  type TestDatabase,
  type WebActor,
} from "../../src/testing.ts";

const company = randomUUID();
const holder = randomUUID();
const site = randomUUID();
let db: TestDatabase;
let business: pg.Pool;
let migrator: pg.Pool;
let olga: WebActor;
let anna: string;
let sales: string;

beforeAll(async () => {
  db = await createTestDatabase();
  const runtime = db.pool(RUNTIME_ROLE);
  business = db.pool(BUSINESS_ROLE);
  migrator = db.pool(MIGRATOR_ROLE);
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies(id,name) values ($1,'Sample')", [company]),
  );
  const id = await createOwner(
    runtime,
    company,
    {
      code: await issueInstallCode(runtime, company),
      name: "Olga",
      email: "olga@example.org",
    },
    async () => "hash",
  );
  olga = {
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  };
  anna = await createPerson(
    business,
    company,
    olga,
    { name: "Anna", email: "anna@example.org" },
    async () => "hash",
  );
  sales = (await readRoles(business, company, olga)).find((role) => role.readyKey === "sales")
    ?.id as string;
  await withCompany(migrator, company, (client) =>
    client.query("insert into weft.sites(company_id,id,name) values ($1,$2,'North')", [
      company,
      site,
    ]),
  );
}, 120_000);
afterAll(() => db?.drop());

const own = (sql: string, values: unknown[] = []) =>
  withCompany(migrator, company, (client) => client.query(sql, values));
const add = () =>
  own(
    "insert into weft_auth.users(id,name,email,technical,deactivated_at) values ($1,'Waiting for a holder','custody@weft.invalid',true,now())",
    [holder],
  );

// What the migration added to each function, so a test can take it away again.
const RULES: Record<string, [string, string]> = {
  "weft.grant_covers(uuid,text,text,text[],uuid,uuid[],uuid)": [
    "and (p_resource='user' and p_record=weft.technical_holder()) is not true",
    "",
  ],
  "weft.team_members()": ["where not u.technical", ""],
  "weft.team_access()": ["where not u.technical", ""],
  "weft.team_other_person(uuid)": ["if person.technical or (", "if false and ("],
};
/** The answers an owner gets, with one rule of the migration taken away. */
async function answers(without?: string) {
  const undo = new Error("undo");
  let seen: unknown;
  await withCompany(migrator, company, async (client) => {
    if (without) {
      const [rule, before] = RULES[without] as [string, string];
      const { rows } = await client.query("select pg_get_functiondef($1::regprocedure) as body", [
        without,
      ]);
      expect(rows[0].body).toContain(rule);
      await client.query(rows[0].body.replace(rule, before));
    }
    await client.query("select weft.prove_session($1)", [olga.credential.session]);
    const { rows } = await client.query(
      `select (select jsonb_agg(to_jsonb(m)) from weft.team_members() m) as members,
         (select jsonb_agg(to_jsonb(a)) from weft.team_access() a) as access,
         (select jsonb_agg(jsonb_build_array(r.resource,o,f,u.name,
             weft.grant_covers($1,r.resource,o,array[f],u.id,weft.person_sites(u.id),u.id)) order by r.resource,o,f,u.name)
           from weft_meta.resource_fields r(resource,f),unnest(array['read','create','update','delete']) o,weft_auth.users u) as grants`,
      [olga.id],
    );
    seen = rows[0];
    throw undo;
  }).catch((error) => {
    if (error !== undo) throw error;
  });
  return seen;
}

it("changes nothing where no copy was ever restored", async () => {
  const now = await answers();
  expect(JSON.stringify(now)).toContain("Anna");
  for (const name of Object.keys(RULES)) expect([name, await answers(name)]).toEqual([name, now]);
  // The ordinary life of a person, with the phase of an open server and with none.
  for (const phase of ["", "open"]) {
    await own(`comment on schema weft_meta is '${phase}'`);
    await deactivatePerson(business, company, olga, anna);
    await reactivatePerson(business, company, olga, anna);
    await setPersonRoles(business, company, olga, anna, [sales]);
    await setPersonSites(business, company, olga, anna, [site]);
  }
  const person = (await readTeam(business, company, olga)).find(({ id }) => id === anna);
  expect(person).toMatchObject({ roleIds: [sales], siteIds: [site] });
  expect((await readTeamAccess(business, company, olga)).map((p) => p.active)).toEqual([
    true,
    true,
  ]);
});

it("keeps the technical holder from being a person", async () => {
  await add();
  await expect(
    own(
      "insert into weft_auth.users(name,email,technical,deactivated_at) values ('Two','two@weft.invalid',true,now())",
    ),
  ).rejects.toThrow("users_one_technical");
  for (const change of ["deactivated_at=null", "two_factor_enabled=true"])
    await expect(
      own(`update weft_auth.users set ${change} where id=$1`, [holder]),
      change,
    ).rejects.toThrow("users_technical_never_enters");
  // Neither a new row nor the row of somebody else can become its role, place or sign-in.
  for (const [table, columns, values] of [
    ["weft.user_roles", "company_id,role_id,user_id", `'${company}','${sales}'`],
    ["weft.user_sites", "company_id,site_id,user_id", `'${company}','${site}'`],
    ["weft_auth.accounts", "account_id,provider_id,user_id", "'one','credential'"],
  ]) {
    await expect(
      own(`insert into ${table}(${columns}) values (${values},$1)`, [holder]),
      table,
    ).rejects.toThrow("the technical holder is not a person");
    await expect(
      own(`update ${table} set user_id=$1 where user_id=$2`, [holder, anna]),
      table,
    ).rejects.toThrow("the technical holder is not a person");
  }
  await expect(openFullSession(db, holder)).rejects.toThrow();
  // Delivery settings require the owner of the current web session.
  await withCompany(migrator, company, async (client) => {
    await client.query("select weft.prove_session($1)", [olga.credential.session]);
    const access = await client.query(
      "select weft.record_web_owner($1) as allowed, (select count(*)::int from weft.delivery_days()) as settings",
      [holder],
    );
    expect(access.rows).toEqual([{ allowed: false, settings: 1 }]);
  });
});

it("shows the technical holder in no list and lets no action reach it", async () => {
  await own(
    "insert into weft_auth.account_locks(user_id,locked_at,locked_until) values ($1,now(),now()+interval '1 hour')",
    [holder],
  );
  for (const list of [readTeam, readTeamAccess])
    expect((await list(business, company, olga)).map((p) => p.id).sort()).toEqual(
      [olga.id, anna].sort(),
    );
  expect(await lockedAccounts(business, company, olga)).toEqual([]);
  for (const [name, action] of Object.entries({
    reactivate: () => reactivatePerson(business, company, olga, holder),
    deactivate: () => deactivatePerson(business, company, olga, holder),
    reset: () => resetSecondFactor(business, company, olga, holder),
    roles: () => setPersonRoles(business, company, olga, holder, [sales]),
    "no roles": () => setPersonRoles(business, company, olga, holder, []),
    sites: () => setPersonSites(business, company, olga, holder, [site]),
    "no sites": () => setPersonSites(business, company, olga, holder, []),
  }))
    await expect(action(), name).rejects.toMatchObject({ name: "ActionDeniedError" });
  // The import of a team changes people too, and passes through the same check.
  await expect(
    withCompany(migrator, company, async (client) => {
      await client.query("select weft.prove_session($1)", [olga.credential.session]);
      await client.query("select weft.team_other_person($1)", [holder]);
    }),
  ).rejects.toThrow("only the console");
  // Each rule does its own part: without it the technical holder shows.
  const now = await answers();
  for (const name of Object.keys(RULES).slice(0, 3))
    expect(await answers(name), name).not.toEqual(now);
});

it("gives the technical holder no new work", async () => {
  const { rows } = await own(
    `select jsonb_build_object(
       'activity_assignee_allowed',weft.activity_assignee_allowed($2,$1),
       'contact_receiver_allowed',weft.contact_receiver_allowed($1,jsonb_populate_record(null::weft.contacts,
         jsonb_build_object('company_id',$3::uuid,'id',gen_random_uuid(),'site_id',$4::uuid,'assignee',$2::uuid))),
       'import_person_in_company',weft.import_person_in_company($3,$1,null),
       'mail_operator',weft.mail_operator($1,$4),
       'meta_agent',weft.meta_agent($1,$4),
       'sequence_owner',weft.sequence_owner($1),
       'queue_operator',weft.queue_operator($1,jsonb_populate_record(null::weft.conversation_queues,jsonb_build_object('site_id',$4::uuid,'operators',array[$1::uuid])))) as allowed`,
    [holder, olga.id, company, site],
  );
  const guards = Object.keys(rows[0].allowed);
  expect(Object.values(rows[0].allowed)).toEqual(guards.map(() => false));
  // Every function that writes who holds a row asks one of those, or takes no
  // person from its caller.
  const found = await own(
    `with held(t,c) as (values ('contacts','assignee'),('records','assignee'),('after_sales','assignee'),('activities','assignee'),
         ('conversation_threads','received_by'),('conversation_threads','claimed_by'),('mailboxes','operator_id'),('conversation_queues','operators'))
       select distinct proname as name from pg_proc,held where pronamespace='weft'::regnamespace and prosrc!~$1
         and (prosrc~('insert into\\s+weft\\.'||t||'\\s*\\([^)]*\\m'||c||'\\M') or prosrc~('update\\s+weft\\.'||t||'\\M[^;]*set[^;]*\\m'||c||'\\s*=')) order by 1`,
    [guards.join("|")],
  );
  expect(found.rows.map((row) => row.name)).toEqual([
    "apply_sales_recovery", // restores the recorded non-technical holder during offline recovery
    "calendar_job", // the person of the calendar
    "calendar_web", // the person of the session
    "contact_create", // the person of the session
    "contact_unmerge_work", // the person of the contact that returns to them
    "conversation_sequences_prepare", // the author, who must be active
    "conversation_start", // the person of the session
    "quote_email_begin", // the person of the session
    "record_contract_write_base", // the person of the session
    "web_appoint", // site_people, who are active
    "web_restart", // the same holder, in the thread that replaces the old one
  ]);
});

// Every function that reads people without asking that they be active, by the
// reason why the technical holder does not come out of it as a person.
const READERS: Record<string, string> = {
  "leaves the technical holder out": "team_access team_members",
  "runs after grant_covers admitted the action on that person": `
    team_deactivate_person team_other_person team_reactivate_person team_reset_second_factor team_set_roles team_set_sites
    unlock_person_account import_team`,
  "asks grant_covers for each person": "locked_accounts_for",
  "asks for a role or for access to the row":
    "after_sales_queue automation_list automation_register import_require_owner",
  "asks for a sign-in, which the technical holder has not": `
    count_failure import_set_password_hash issue_password_reset record_secret_failure record_sign_in_failure
    unlock_account upgrade_imported_password`,
  "makes a new person": "team_create_person",
  "is about a connection, a signature or an approval of an active person": `
    acceptance_checklist assistant_key_lock assistant_usable lock_review oauth_consent_lock oauth_redeem plugin_flow
    quote_sign quote_sign_number quote_signature_for`,
  "shows the name beside the work it holds":
    "address_view contact_duplicates_for contact_take_for duplicate_matches open_purpose_erasures order_production person_name_for sales_originals shop_context shop_view",
  "finds the work of a shop, whoever holds it, and gives the people to no caller": "agenda_people",
  "says who may see a fact about a person": "record_scope",
  "asks contact_receiver_allowed for each person": "contact_group_for contact_handover_for",
  "says of the person who had the contact only that they are not active": "contact_giver_left",
  "blocks erasing a contact with held sales while the technical holder holds it": "person_blocked",
};
it("knows every function that reads or changes people", async () => {
  const { rows } = await own(
    `select proname as name from pg_proc where pronamespace in ('weft'::regnamespace,'weft_auth'::regnamespace)
       and prorettype<>'trigger'::regtype and prosrc~'weft_auth\\.users' and prosrc!~'deactivated_at is null' or proname in ('team_access','team_reactivate_person') order by 1`,
  );
  expect(rows.map((row) => row.name)).toEqual(
    [
      ...new Set([...Object.values(READERS).join(" ").trim().split(/\s+/), "technical_holder"]),
    ].sort(),
  );
  // Nobody becomes active except through the one check of the phase.
  const active = await own(
    `select proname as name,prosrc~'weft\\.team_other_person\\(' as checked from pg_proc
       where pronamespace in ('weft'::regnamespace,'weft_auth'::regnamespace) and prosrc~'deactivated_at\\s*=' order by 1`,
  );
  expect(active.rows).toEqual(
    ["import_team", "team_deactivate_person", "team_reactivate_person"].map((name) => ({
      name,
      checked: true,
    })),
  );
});

it("lets only the console bring somebody back while a copy is under review", async () => {
  await deactivatePerson(business, company, olga, anna);
  await withCompany(migrator, company, (client) => setPhase(client, "review"));
  await expect(reactivatePerson(business, company, olga, anna)).rejects.toMatchObject({
    cause: { message: "only the console of a restored copy admits this person" },
  });
  // Who works in the review can still be stopped.
  await own("update weft_auth.users set deactivated_at=null where id=$1", [anna]);
  await deactivatePerson(business, company, olga, anna);
  await withCompany(migrator, company, (client) => setPhase(client, "open"));
  await reactivatePerson(business, company, olga, anna);
});
