// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { assistantFixture } from "../../src/assistant-demo.ts";
import { setContactStatuses } from "../../src/contact-statuses.ts";
import {
  ActionDeniedError,
  addContactActivity,
  changeContactTask,
  createContact,
  createDeal,
  createPerson,
  installOfficialPlugin,
  listDealStages,
  moveDeal,
  publishContactFields,
  readContactCustomFields,
  readContactRelations,
  readContactStatuses,
  readRecordHistory,
  setContactCustomValue,
  setContactRelation,
  setContactStatus,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  VENDITE_ID,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import {
  confirmed,
  exclusions,
  followPaths,
  ordinary,
  pluginWrites,
} from "../../src/tools/catalogue.ts";

let db: TestDatabase;
let f: Awaited<ReturnType<typeof assistantFixture>>;
beforeAll(async () => {
  db = await createTestDatabase();
  f = await assistantFixture(db);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
});

it("matches every SQL admission class and every versioned follow path independently", async () => {
  const rows = await f.admin.query(
    "select action_id||'@'||action_version as action,assistant from weft_meta.actions",
  );
  const expected = [
    ...pluginWrites,
    ...ordinary.map(({ action }) => ({ action, assistant: "exposed" })),
    ...confirmed.map(({ action }) => ({ action, assistant: "confirmable" })),
    ...exclusions.flatMap((group) =>
      group.actions.map((action) => ({ action, assistant: "excluded" })),
    ),
  ];
  expect(rows.rows).toHaveLength(expected.length);
  expect(rows.rows).toEqual(expect.arrayContaining(expected));
  const reviewable = await f.admin.query(
    "select tool as name,action_id||'@'||action_version as action from weft_meta.assistant_reviews order by tool",
  );
  expect(reviewable.rows).toEqual(
    [...confirmed, { name: "plugin.review", action: "core.plugin.record.reviewed@1" }]
      .map(({ name, action }) => ({ name, action }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  );
  expect(
    (
      await f.admin.query(
        "select has_function_privilege('weft_assistant','weft.request_confirmation(text,uuid,jsonb)','execute') as allowed",
      )
    ).rows[0].allowed,
  ).toBe(false);
  const edges =
    await f.admin.query(`select root_id||'@'||root_version as root,parent_id||'@'||parent_version as parent,
 child_id||'@'||child_version as child from weft_meta.assistant_follows`);
  expect(edges.rows).toHaveLength(followPaths.length);
  expect(edges.rows).toEqual(
    expect.arrayContaining(followPaths.map(({ root, parent, child }) => ({ root, parent, child }))),
  );
});

it("enters the typed effect first in every active reviewed writer and follow", async () => {
  const rows = await f.admin.query<{ proname: string; prosrc: string; args: string[] | null }>(
    `select proname,prosrc,proargnames as args from pg_proc where pronamespace='weft'::regnamespace`,
  );
  for (const tool of [
    ...confirmed,
    ...ordinary.filter((t) => followPaths.some((e) => e.child === t.action)),
  ]) {
    const definitions = rows.rows.filter((row) => row.proname === tool.writer);
    expect(definitions, tool.name).toHaveLength(1);
    // A writer the signature chain runs is a wrapper of exactly this form: it
    // calls its body at once without a signing proof, so the body below must
    // enter the typed effect first, as any writer does.
    let body = definitions[0]?.prosrc ?? "";
    let step: string | undefined;
    let target: string | undefined;
    if (body.includes(`weft.${tool.writer}_held(`)) {
      const held = `weft\\.${tool.writer}_held\\(${(definitions[0]?.args ?? []).join(", ")}\\)`;
      const action = tool.action.split("@")[0]?.replaceAll(".", "\\.");
      const wrapper = body
        .replace(/\s+/g, " ")
        .match(
          new RegExp(
            `^ declare (\\w+) [a-z\\[\\]]+; begin if not weft\\.signing_proven\\(\\) then return ${held}; end if; ` +
              `perform weft\\.quote_sign_step\\(([^;]*'${action}'[^;]*), (p_\\w+)\\); perform weft\\.signing_hold\\(\\); ` +
              `\\1 := ${held}; perform weft\\.signing_release\\(\\); return \\1; end $`,
          ),
        );
      expect(wrapper, tool.name).not.toBeNull();
      step = wrapper?.[2];
      target = wrapper?.[3];
      const bodies = rows.rows.filter((row) => row.proname === `${tool.writer}_held`);
      expect(bodies, tool.name).toHaveLength(1);
      body = bodies[0]?.prosrc ?? "";
    }
    // Taking a contact (0146) runs the same move with another reason. The door of
    // giving refuses that reason, then calls the move at once with its own values.
    if (tool.writer === "contact_hand_over") {
      expect(body.replace(/\s+/g, " ").trim(), tool.name).toBe(
        "begin if p_reason is distinct from 'given' then raise exception 'unknown reason' using errcode='22023'; end if; " +
          `return weft.contact_handover_move(${definitions[0]?.args?.join(",")}); end`,
      );
      const moves = rows.rows.filter((row) => row.proname === "contact_handover_move");
      expect(moves, tool.name).toHaveLength(1);
      expect(moves[0]?.args).toEqual(definitions[0]?.args);
      body = (moves[0]?.prosrc ?? "").replace(
        "case p_reason when 'taken' then 'core.contact.taken' else 'core.contact.handed_over' end",
        "'core.contact.handed_over'",
      );
    }
    const first = body.split(";")[0]?.replace(/\s+/g, " ") ?? "";
    expect(first, tool.name).toMatch(
      /^ declare company (pg_catalog\.)?uuid ?:= ?weft\.team_effect\(\s*p_call,/,
    );
    expect(first).toContain(`'${tool.action.split("@")[0]}'`);
    // The step asked before the hold names the action and target of the effect.
    if (step && target) {
      expect(first.replace(/\(\s+/g, "("), tool.name).toContain(
        `weft.team_effect(p_call, ${step}, `,
      );
      expect(first, tool.name).toMatch(new RegExp(`, '[a-z_.]+', ${target}\\b`));
    }
    const args = tool.checkedArgs ?? followPaths.find((e) => e.child === tool.action)?.args;
    expect(args).toBeDefined();
    const fields = args
      ?.split(" ")
      .map((key) => `'${key}', p_${key}`)
      .join(", ");
    const normalized = first
      .replace("weft.order_revision_input(p_quote, p_previous, p_change)", "p_change")
      .replaceAll(", ", ",");
    const object = args ? `jsonb_build_object(${fields})` : "'{}'::jsonb";
    expect(normalized, tool.name).toMatch(
      new RegExp(`,[ ]*${object.replaceAll(", ", ",").replace(/[(){}]/g, "\\$&")}\\)$`),
    );
    expect(tool.sql).toBe(tool.writer);
  }
});

it("commits an ordered batch and rolls back earlier children on a denied contact", async () => {
  const { admin, company, web, actor, business, assistant, contact, siteId } = f;
  const statuses = await readContactStatuses(assistant, company, actor);
  const lost = statuses.find((s) => s.type === "lost")?.id;
  const open = statuses.find((s) => s.type === "open")?.id;
  if (!lost || !open) throw new Error("Missing statuses");
  const next = await createContact(business, company, web, {
    name: "Second",
    kind: "person",
    siteId,
  });
  expect(await setContactStatus(assistant, company, actor, contact, lost)).toBe(true);
  const history = await readRecordHistory(assistant, company, actor, "contact", contact);
  const fact = history?.rows.find((r) => r.action === "core.contact.status_changed");
  if (!fact) throw new Error("Missing status event");
  await undoHistory(assistant, company, actor, "contact", contact, fact.id);
  await expect(
    setContactStatuses(assistant, company, actor, [contact, next], lost),
  ).rejects.toThrow();
  await setContactStatuses(business, company, web, [next, contact], lost);
  const read = async () =>
    (
      await admin.query(
        `select id,status_id from weft.contacts where id=any($1::uuid[]) order by id`,
        [[contact, next]],
      )
    ).rows;
  expect((await read()).map((r) => r.status_id)).toEqual([lost, lost]);
  const facts = async () =>
    (
      await admin.query(
        `select action_id,target_id from weft.audit_facts where action_id like 'core.contact.status_changed%' and via='web' and outcome='succeeded' order by action_id collate "C",target_id`,
      )
    ).rows;
  expect(await facts()).toEqual([
    ...[next, contact]
      .sort()
      .map((target_id) => ({ action_id: "core.contact.status_changed", target_id })),
    { action_id: "core.contact.status_changed_many", target_id: next },
  ]);
  await expect(
    setContactStatuses(business, company, web, [contact, randomUUID()], open),
  ).rejects.toThrow();
  expect((await read()).map((r) => r.status_id)).toEqual([lost, lost]);
  expect(await facts()).toHaveLength(3);

  // The salesperson can change their own contact but not the owner's.
  const user = await createPerson(
    business,
    company,
    web,
    { name: "Sales", email: "sales@example.test" },
    async () => "fixture",
  );
  const role = (await admin.query("select id from weft.roles where ready_key='sales'")).rows[0].id;
  await setPersonRoles(business, company, web, user, [role]);
  await setPersonSites(business, company, web, user, [siteId]);
  const sales = {
    kind: "user",
    id: user,
    credential: { kind: "web", session: await openFullSession(db, user) },
  } as const;
  const own = await createContact(business, company, sales, {
    name: "Own",
    kind: "person",
    siteId,
  });
  await expect(
    setContactStatuses(business, company, sales, [own, contact], lost),
  ).rejects.toThrow();
  expect(
    (await admin.query("select status_id from weft.contacts where id=$1", [own])).rows[0].status_id,
  ).not.toBe(lost);
  expect(await facts()).toHaveLength(3);
  await expect(
    setContactStatuses(business, company, web, [contact, contact], open),
  ).rejects.toThrow();
});

it("keeps a standalone assistant deal move and its customer follow under the same proof", async () => {
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  const { admin, company, web, actor, business, assistant, siteId, connection } = f;
  for (const plugin of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(business, company, web, plugin);
  const contact = await createContact(business, company, web, {
    name: "Buyer",
    kind: "person",
    siteId,
  });
  const deal = await createDeal(assistant, company, actor, contact, "Sale");
  const won = (await listDealStages(assistant, company, actor)).find(
    (stage) => stage.type === "won",
  );
  if (!won) throw new Error("Missing won stage");
  await moveDeal(assistant, company, actor, deal, won.id);
  const facts =
    await admin.query(`select action_id,target_id,connection,confirmation from weft.audit_facts
 where action_id in ('core.deal.moved','core.contact.became_customer') and outcome='succeeded' order by action_id`);
  expect(facts.rows).toEqual([
    {
      action_id: "core.contact.became_customer",
      target_id: contact,
      connection,
      confirmation: null,
    },
    { action_id: "core.deal.moved", target_id: deal, connection, confirmation: null },
  ]);
});

it("keeps destructive variants out of ordinary edits and their inverses", async () => {
  const { admin, company, web, actor, business, assistant, contact, siteId } = f;
  const plain = [assistant, company, actor] as const;
  await addContactActivity(...plain, contact, {
    kind: "task",
    title: "Review",
    localTime: "2030-05-08T10:00",
    assignee: web.id,
  });
  const task = (
    await admin.query("select id from weft.activities where contact_id=$1 and kind='task'", [
      contact,
    ])
  ).rows[0].id;
  await expect(
    changeContactTask(...plain, contact, { operation: "delete", task, revision: task }),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  await changeContactTask(...plain, contact, { operation: "complete", task, revision: task });
  const relatedId = await createContact(business, company, web, {
    name: "Related",
    kind: "person",
    siteId,
  });
  await setContactRelation(...plain, contact, {
    relatedId,
    expectedRevision: null,
    type: "family",
    direction: null,
  });
  const pair = (await readContactRelations(...plain, contact))?.relations.find(
    (r) => r.id === relatedId,
  );
  if (!pair) throw new Error("Missing relation");
  await expect(
    setContactRelation(...plain, contact, {
      relatedId,
      expectedRevision: pair.revision,
      type: null,
      direction: null,
    }),
  ).rejects.toBeInstanceOf(ActionDeniedError);
  await publishContactFields(
    business,
    company,
    web,
    JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { label: { type: "string" } },
      additionalProperties: false,
    }),
    "team",
  );
  const field = (await readContactCustomFields(...plain, contact))?.fields[0];
  if (!field) throw new Error("Missing field");
  await setContactCustomValue(...plain, contact, field.id, field.access, JSON.stringify("Value"));
  await expect(
    setContactCustomValue(...plain, contact, field.id, field.access, null),
  ).rejects.toThrow();
  for (const action of ["core.contact.custom_value_changed", "core.contact.relation_changed"]) {
    const event = (await readRecordHistory(...plain, "contact", contact))?.rows.find(
      (r) => r.action === action && r.outcome === "succeeded",
    );
    if (!event) throw new Error("Missing edit");
    await expect(undoHistory(...plain, "contact", contact, event.id)).rejects.toBeInstanceOf(
      ActionDeniedError,
    );
    await undoHistory(business, company, web, "contact", contact, event.id);
  }
});
