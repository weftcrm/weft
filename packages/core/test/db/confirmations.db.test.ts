// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import {
  executeConfirmation,
  type ReviewRequest,
  reviewConfirmation,
} from "../../src/confirmations.ts";
import { proveCredential } from "../../src/credentials.ts";
import {
  addQuoteLine,
  createContact,
  createDeal,
  createPerson,
  createPriceList,
  createProduct,
  createQuote,
  createVariant,
  handOverContact,
  installOfficialPlugin,
  JOBS_ROLE,
  listPrices,
  readContactStatuses,
  readNotifications,
  readRoles,
  selectRegime,
  setPersonRoles,
  setPersonSites,
  setPrice,
  VENDITE_ID,
  withCompany,
  withdrawPrice,
} from "../../src/index.ts";
import * as gate from "../../src/plugin-runner/gate.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";
import { requestConfirmation } from "./confirmation-request.ts";

let db: TestDatabase;
let f: Awaited<ReturnType<typeof assistantFixture>>;
let lost: string;
let other: string;
const denied = { code: "42501" };
const bulk = "core.contact.status_changed_many";
const contact = (name: string) =>
  createContact(f.business, f.company, f.web, { name, siteId: f.siteId, kind: "person" });
beforeAll(async () => {
  db = await createTestDatabase();
  f = await assistantFixture(db);
  vi.spyOn(gate, "targetBarrierStatus").mockResolvedValue("barrier_ready");
  for (const plugin of ["com.weft.tax-it", VENDITE_ID])
    await installOfficialPlugin(f.business, f.company, f.web, plugin);
  await selectRegime(f.business, f.company, f.web, "it");
  lost =
    (await readContactStatuses(f.business, f.company, f.web)).find((s) => s.type === "lost")?.id ??
    "";
  other = await openFullSession(db, f.web.id);
});
beforeEach(async () => {
  await f.admin.query("update weft.assistant_person_rates set writes='[]'");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db?.drop();
});

const request = (r: ReviewRequest, actor = f.actor) =>
  requestConfirmation(f.assistant, f.company, actor, r);
const batch = (contacts = [f.contact]): ReviewRequest => ({
  action: bulk,
  target: contacts[0] ?? "",
  input: { contacts, status: lost },
});
const view = (id: string) => reviewConfirmation(f.business, f.company, f.web, id);
const execute = (id: string) => executeConfirmation(f.business, f.company, f.web, id);
const state = async (id: string) =>
  (await f.admin.query("select * from weft.assistant_confirmations where id=$1", [id])).rows[0];
async function pending(r = batch()) {
  const id = await request(r);
  const review = await view(id);
  if (review.state !== "pending" || !review.nonce) throw new Error("Missing challenge");
  const decision = { nonce: review.nonce, digest: review.digest, decision: "approved" as const };
  return {
    id,
    decision,
    approve: () => reviewConfirmation(f.business, f.company, f.web, id, decision),
  };
}
async function approved(r = batch()) {
  const { id, approve } = await pending(r);
  expect((await approve()).state).toBe("approved");
  return id;
}
async function committed(id: string, parents: (number | null)[]) {
  const r = await state(id);
  expect(r.state).toBe("done");
  expect(r.outcome.facts).toHaveLength(parents.length);
  const rows = await f.admin.query(
    `select s.parent_ordinal from weft.assistant_confirmation_steps s
 join weft.action_attempts a on a.id=s.claimed and a.state='reconciled'
 join weft.audit_facts f on f.id=s.claimed and f.confirmation=s.confirmation and f.outcome='succeeded'
 join weft.team_effects e on e.id=s.claimed and e.recorded
 where s.confirmation=$1 and s.effect_checked order by s.ordinal`,
    [id],
  );
  expect(rows.rows.map((s) => s.parent_ordinal)).toEqual(parents);
  expect(JSON.stringify(r.outcome)).not.toContain("previous");
}

it("cancels the reviewed draft once and reconciles the root before returning", async () => {
  const quote = await createQuote(f.business, f.company, f.web, f.contact, "Draft");
  const id = await approved({ action: "core.quote.cancelled", target: quote, input: {} });
  await execute(id);
  await execute(id);
  await committed(id, [null]);
  expect(
    (await f.admin.query("select status from weft.quotes where id=$1", [quote])).rows[0].status,
  ).toBe("cancelled");
});
it("sets no price that changed after the person saw it, and puts none back on sale", async () => {
  const ctx = [f.business, f.company, f.web] as const;
  const product = await createProduct(...ctx, "Stool");
  const list = await createPriceList(...ctx, "Assistant", "EUR", true);
  const now = async (variant: string) => {
    const found = (await listPrices(...ctx)).find((p) => p.variantId === variant);
    if (!found) throw new Error("Missing price");
    return found;
  };
  const sets = (variant: string) =>
    approved({
      action: "core.catalog.price_set",
      target: variant,
      input: { listId: list, variantId: variant, amountMinor: "20000" },
    });
  const variant = await createVariant(...ctx, product, "Red");
  await setPrice(...ctx, list, variant, 10_000n);
  const stale = await sets(variant);
  await setPrice(...ctx, list, variant, 15_000n, await now(variant));
  await execute(stale);
  expect((await view(stale)).state).toBe("changed");
  expect(await now(variant)).toMatchObject({ amountMinor: 15_000n, withdrawn: false });

  // There was no price when the person approved the first one.
  const fresh = await createVariant(...ctx, product, "Green");
  const first = await sets(fresh);
  await setPrice(...ctx, list, fresh, 15_000n);
  await execute(first);
  expect((await view(first)).state).toBe("changed");
  expect(await now(fresh)).toMatchObject({ amountMinor: 15_000n });

  const seen = await now(variant);
  await withdrawPrice(...ctx, seen.id, seen);
  const back = await sets(variant);
  await expect(execute(back)).rejects.toThrow();
  expect(await now(variant)).toMatchObject({ amountMinor: 15_000n, withdrawn: true });
});
it("binds the absorbed contact and refuses a different secondary argument", async () => {
  const target = await contact("Kept"),
    absorbedId = await contact("Combined");
  const action = "core.contact.merged";
  const id = await approved({ action, target, input: { absorbedId } });
  const call = await bind(id, action, target);
  await expect(
    t2(id, call, (c) => c.query("select weft.contact_merge($1,$2,$3)", [call, target, f.contact])),
  ).rejects.toMatchObject(denied);
  await fail(call);
  const next = await approved({ action, target, input: { absorbedId } });
  await execute(next);
  await committed(next, [null]);
});
it("proposes to give a contact to a colleague, and never to the person the assistant works for", async () => {
  const action = "core.contact.handed_over";
  const ctx = [f.business, f.company, f.web] as const;
  const to = await createPerson(
    ...ctx,
    { name: "Marco", email: "marco@example.test" },
    async () => "hash",
  );
  const sales = (await readRoles(...ctx)).find((role) => role.readyKey === "sales")?.id ?? "";
  await setPersonRoles(...ctx, to, [sales]);
  await setPersonSites(...ctx, to, [f.siteId]);
  const target = await contact("Given");
  const from = f.web.id;
  const give = (receiver: string, holder = from): ReviewRequest => ({
    action,
    target,
    input: { from: holder, to: receiver, reason: "given" },
  });
  const holder = async () =>
    (await f.admin.query("select assignee from weft.contacts where id=$1", [target])).rows[0]
      .assignee;
  await expect(request(give(to, to))).rejects.toMatchObject(denied);
  const stale = await pending(give(to));
  expect(await view(stale.id)).toMatchObject({
    view: { action, handover: { to: "Marco", stops: [] } },
  });
  expect(await holder()).toBe(from);
  const id = await approved(give(to));
  await execute(id);
  await committed(id, [null]);
  expect(await holder()).toBe(to);
  expect((await stale.approve()).state).toBe("changed");
  // The person may take it back in Weft, not through the assistant.
  await expect(request(give(from, to))).rejects.toMatchObject(denied);
  await handOverContact(...ctx, target, { from: to, to: from, reason: "given", family: [] });
  expect(await holder()).toBe(from);
  // The tests of this file share the person, and a person has thirty reviews in a day.
  await f.admin.query(
    `update weft.assistant_confirmations set created_at=created_at-interval '1 day',
       expires_at=expires_at-interval '1 day' where id=any($1)`,
    [[stale.id, id]],
  );
});
it("creates an order, wins its deal and makes the buyer a customer in depth-first order", async () => {
  const ctx = [f.business, f.company, f.web] as const;
  const buyer = await contact("Buyer");
  const deal = await createDeal(...ctx, buyer, "Sale");
  const target = await createQuote(...ctx, buyer, "Order", deal);
  const product = await createProduct(...ctx, "Chair");
  const variant = await createVariant(...ctx, product, "Blue");
  const list = await createPriceList(...ctx, "Retail", "EUR", true);
  await setPrice(...ctx, list, variant, 12000n);
  const priceId = (await listPrices(...ctx)).find((p) => p.variantId === variant)?.id;
  if (!priceId) throw new Error("Missing price");
  await addQuoteLine(...ctx, target, {
    kind: "vendite.product",
    priceId,
    body: "Chair",
    quantity: 2,
    category: "standard",
  });
  const stale = await pending({ action: "core.quote.cancelled", target, input: {} });
  await addQuoteLine(...ctx, target, {
    kind: "vendite.text",
    priceId: null,
    body: "New terms",
    quantity: 1,
  });
  expect((await stale.approve()).state).toBe("changed");
  const root = await mkdtemp(join(tmpdir(), "review-"));
  try {
    async function* upload() {
      yield Buffer.from(
        '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
      );
    }
    await acceptQuoteFixture(
      f.runtime,
      ...ctx,
      target,
      upload(),
      "multipart/form-data; boundary=sheet",
      root,
      null,
    );
    const create = {
      action: "core.order.created",
      target,
      input: { previous: null, change: null },
    } as const;
    const wrong = await approved(create);
    const rootCall = await bind(wrong, create.action, target, "quote");
    await expect(
      t2(wrong, rootCall, async (c) => {
        await c.query("select weft.order_write($1,$2,null,null)", [rootCall, target]);
        await c.query(
          "select weft.open_person_attempt($1,'mcp','core.contact.became_customer',1,'contact',$2,'owner',60,$3)",
          [randomUUID(), buyer, rootCall],
        );
      }),
    ).rejects.toMatchObject({ ...denied, message: "unexpected step" });
    await fail(rootCall);
    const id = await approved(create);
    await execute(id);
    await committed(id, [null, 0, 1]);
    const { personRights } = await import("../../src/index.ts");
    await f.admin.query(
      `insert into weft.payment_events(company_id,request_id,actor,lineage,kind,amount,input)
      select company_id,gen_random_uuid(),$2,lineage,'receipt',123,'{"means":"cash","paidOn":"2026-01-05"}' from weft.quotes where id=$1`,
      [target, f.web.id],
    );
    expect(await personRights(...ctx, buyer, "export")).toMatchObject({
      review: false,
      data: {
        quotes: [{ title: "Order", lines: [{ body: "Chair" }, { body: "New terms" }] }],
        orders: [{ document: expect.anything() }],
        payments: [{ amount: "123" }],
        deals: [{ title: "Sale", moves: expect.any(Array) }],
      },
    });
    const previous = (
      await f.admin.query("select id from weft.order_revisions where quote_id=$1", [target])
    ).rows[0].id;
    const change = {
      kind: "vendite.product",
      priceId,
      body: "Chair",
      quantity: 1,
      category: "standard",
      discountBps: 0,
    } as const;
    const revision = { action: "core.order.revised", target, input: { previous, change } } as const;
    const discounted = { ...change, discountBps: 500 };
    // Bypass the transport to check both SQL admission and the effective
    // writer on a real, bound revision. An existing order stays untouched.
    await expect(
      withCompany(f.assistant, f.company, async (c) => {
        await proveCredential(c, f.actor.credential);
        await c.query(
          "select weft.assistant_request('order.revise','core.order.revised',$1,$2,null)",
          [target, { previous, change: discounted }],
        );
      }),
    ).rejects.toMatchObject({ ...denied, message: "assistant_excluded" });
    const revisionId = await approved(revision);
    const attempt = await bind(revisionId, revision.action, target, "quote");
    await expect(
      t2(revisionId, attempt, (c) =>
        c.query("select weft.order_write($1,$2,$3,$4)", [attempt, target, previous, discounted]),
      ),
    ).rejects.toMatchObject({ ...denied, message: "assistant_excluded" });
    await fail(attempt);
    expect(
      (await f.admin.query("select id from weft.order_revisions where quote_id=$1", [target])).rows,
    ).toEqual([{ id: previous }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("commits all fifty contact receipts and only one terminal result", async () => {
  const ids = [];
  for (let i = 0; i < 50; i++) ids.push(await contact(`Batch ${i}`));
  const id = await approved(batch(ids));
  await execute(id);
  await committed(id, [null, ...ids.map(() => 0)]);
  expect(
    (
      await f.admin.query("select id from weft.contacts where id=any($1) and status_id=$2", [
        ids,
        lost,
      ])
    ).rowCount,
  ).toBe(50);
}, 30000);

const proven = (
  id: string,
  work: (c: pg.PoolClient) => Promise<unknown>,
  session = f.web.credential.session,
) =>
  withCompany(f.business, f.company, async (c) => {
    await proveCredential(c, { kind: "confirmed", session, confirmation: id });
    return work(c);
  });
async function bind(id: string, action: string = bulk, target = f.contact, kind = "contact") {
  const call = randomUUID();
  await proven(id, (c) =>
    c.query("select weft.open_person_attempt($1,'mcp',$2,1,$4,$3,'owner',60)", [
      call,
      action,
      target,
      kind,
    ]),
  );
  return call;
}
const t2 = (id: string, call: string, work: (c: pg.PoolClient) => Promise<unknown>) =>
  proven(id, async (c) => {
    await c.query("select weft.touch_person_attempt($1,60)", [call]);
    return work(c);
  });
const fail = (call: string) =>
  withCompany(f.business, f.company, (c) =>
    c.query("select weft.fail_person_call($1,'owner')", [call]),
  );

it("requires a write credential, queues mail with a bell link and records a refusal", async () => {
  const read = await fixtureCredential(f.admin, f.company, f.web.id, "read");
  await expect(request(batch(), read.actor)).rejects.toMatchObject(denied);
  const { id, decision, approve } = await pending();
  const bell = await readNotifications(f.business, f.company, f.web);
  expect(bell.rows[0]).toMatchObject({ kind: "assistant_confirmation", confirmation: id });
  expect(
    (await f.admin.query("select emailed from weft.notifications where subject_id=$1", [id])).rows,
  ).toEqual([{ emailed: true }]);
  expect(
    (
      await f.admin.query(
        "select expires_at-created_at=interval '15 minutes' as valid from weft.assistant_confirmations where id=$1",
        [id],
      )
    ).rows[0].valid,
  ).toBe(true);
  await reviewConfirmation(f.business, f.company, f.web, id, { ...decision, decision: "denied" });
  await expect(approve()).rejects.toMatchObject(denied);
  expect(await state(id)).toMatchObject({
    decision: "denied",
    state: "denied",
    outcome: { status: "denied" },
    root_call: null,
  });
});
it("binds the digest and nonce to this page, session and request, even for simultaneous taps", async () => {
  const { id, decision, approve } = await pending();
  const second = { ...f.web, credential: { kind: "web" as const, session: other } };
  await expect(
    reviewConfirmation(f.business, f.company, second, id, decision),
  ).rejects.toMatchObject(denied);
  await expect(
    reviewConfirmation(f.business, f.company, f.web, id, { ...decision, digest: "different" }),
  ).rejects.toMatchObject(denied);
  await f.admin.query(
    "update weft.assistant_confirmation_nonces set expires_at=now() where confirmation=$1",
    [id],
  );
  await expect(approve()).rejects.toMatchObject(denied);
  const page = await view(id);
  if (page.state !== "pending" || !page.nonce) throw new Error("Missing challenge");
  const tap = () =>
    reviewConfirmation(f.business, f.company, f.web, id, { ...decision, nonce: page.nonce ?? "" });
  const results = await Promise.allSettled([tap(), tap()]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(await state(id)).toMatchObject({
    state: "approved",
    decision: "approved",
    root_call: null,
    level: "write",
  });
  await executeConfirmation(f.business, f.company, second, id);
  await expect(proven(id, async () => {}, other)).rejects.toMatchObject(denied);
  expect((await state(id)).root_call).toBeNull();
  // A browser crash here leaves exactly one short-lived retry.
  await execute(id);
  await committed(id, [null, 0]);
  await expect(bind(id)).rejects.toMatchObject(denied);
});
it("expires an unbound approval even without a retention pass", async () => {
  const id = await approved();
  await f.admin.query("update weft.assistant_confirmations set approved_until=now() where id=$1", [
    id,
  ]);
  await expect(bind(id)).rejects.toMatchObject(denied);
  await execute(id);
  expect(await state(id)).toMatchObject({ state: "expired", root_call: null });
});
const rootEffect = (c: pg.PoolClient, call: string, ids = [f.contact]) =>
  c.query("select weft.contact_set_status_many($1,$2,$3)", [call, ids, lost]);
const childAction = "core.contact.status_changed";
const openChild = (
  c: pg.PoolClient,
  call: string,
  parent: string,
  target: string,
  action = childAction,
  version = 1,
) =>
  c.query("select weft.open_person_attempt($1,'mcp',$2,$3,'contact',$4,'owner',60,$5)", [
    call,
    action,
    version,
    target,
    parent,
  ]);
const finish = (c: pg.PoolClient, call: string, root: boolean, owner = "owner") =>
  c.query(
    root
      ? "select weft.finish_confirmed_root($1,$2,null)"
      : "select weft.finish_confirmed_step($1,$2,null)",
    [call, owner],
  );
async function refuse(c: pg.PoolClient, run: () => Promise<unknown>) {
  await c.query("savepoint boundary");
  await expect(run()).rejects.toMatchObject(denied);
  await c.query("rollback to boundary");
  await c.query("release boundary");
}
it("checks parent, order, owner and effects and keeps a completed child under a bound root", async () => {
  const ids = [f.contact, await contact("Next")];
  const id = await approved(batch(ids)),
    call = await bind(id);
  await expect(bind(id)).rejects.toMatchObject(denied);
  const foreign = await fixtureCredential(f.admin, f.company, f.web.id);
  await expect(
    withCompany(f.assistant, f.company, async (c) => {
      await proveCredential(c, foreign.actor.credential);
      await c.query("select weft.touch_person_attempt($1,60)", [call]);
    }),
  ).rejects.toMatchObject(denied);
  await t2(id, call, async (c) => {
    const child = randomUUID();
    await refuse(c, () => openChild(c, child, call, f.contact));
    await rootEffect(c, call, ids);
    await refuse(c, () => openChild(c, child, call, ids[1] ?? ""));
    await refuse(c, () => openChild(c, child, randomUUID(), f.contact));
    await refuse(c, () => openChild(c, child, call, f.contact, childAction, 2));
    await refuse(c, () => openChild(c, child, call, f.contact, "core.contact.became_customer"));
    await refuse(c, () => finish(c, call, false));
    await refuse(c, () => finish(c, call, true));
    await refuse(c, () => c.query("select weft.finish_person_call($1,null)", [call]));
    for (const target of ids) {
      const current = randomUUID();
      await openChild(c, current, call, target);
      await refuse(c, () => c.query("select weft.confirmed_input($1)", [current]));
      await refuse(c, () => finish(c, current, false));
      await refuse(c, () =>
        c.query("select weft.contact_set_status($1,$2,$3)", [current, target, randomUUID()]),
      );
      await c.query("select weft.contact_set_status($1,$2,$3)", [current, target, lost]);
      await refuse(c, () => finish(c, current, true));
      await refuse(c, () => finish(c, current, false, "wrong"));
      await finish(c, current, false);
      await refuse(c, () => openChild(c, child, call, target));
      if (target === f.contact) await refuse(c, () => finish(c, call, true));
    }
    await refuse(c, () => finish(c, call, true, "wrong"));
    await finish(c, call, true);
  });
  await committed(id, [null, 0, 0]);
  await fail(call);
  expect((await state(id)).state).toBe("done");
});
it("rolls back a throwing child and closes a crashed root through the worker", async () => {
  const ids = [await contact("Earlier"), await contact("Later")];
  const id = await approved(batch(ids));
  await f.admin.query(`create function public.refuse_later() returns trigger language plpgsql as $$
 begin raise exception 'test refusal'; end $$;
 create trigger refuse_later before update of status_id on weft.contacts for each row
 when(new.id='${ids[1]}') execute function public.refuse_later()`);
  try {
    await expect(execute(id)).rejects.toThrow();
  } finally {
    await f.admin.query(
      "drop trigger refuse_later on weft.contacts; drop function public.refuse_later()",
    );
  }
  expect(await state(id)).toMatchObject({
    state: "failed",
    decision: "approved",
    outcome: { status: "failed" },
  });
  expect(
    (
      await f.admin.query("select id from weft.contacts where id=any($1) and status_id=$2", [
        ids,
        lost,
      ])
    ).rowCount,
  ).toBe(0);
  const next = await approved(),
    call = await bind(next);
  await expect(
    t2(next, call, async (c) => {
      await rootEffect(c, call);
      throw new Error("crash");
    }),
  ).rejects.toThrow("crash");
  await f.admin.query("update weft.action_attempts set lease_expires_at=now() where id=$1", [call]);
  await withCompany(db.pool(JOBS_ROLE), f.company, (c) =>
    c.query("select weft.reconcile_expired_attempts()"),
  );
  expect((await state(next)).state).toBe("failed");
  expect(
    (
      await f.admin.query(
        "select claimed from weft.assistant_confirmation_steps where confirmation=$1 and claimed is not null",
        [next],
      )
    ).rowCount,
  ).toBe(0);
  await f.admin.query(
    "update weft.assistant_confirmations set ended_at=now()-interval '25 hours' where id=$1",
    [next],
  );
  await withCompany(db.pool(JOBS_ROLE), f.company, (c) =>
    c.query("select weft.sweep_assistants()"),
  );
  expect(await state(next)).toMatchObject({
    snapshot: null,
    input: null,
    outcome: null,
    decision: "approved",
  });
});

it("checks deadlines again after a wait for the review row at decision, binding and effect", async () => {
  for (const phase of ["expires_at", "approved_until", "bound_until"]) {
    const { id, approve } = await pending();
    if (phase !== "expires_at") await approve();
    const call = phase === "bound_until" ? await bind(id) : "";
    await f.admin.query("begin");
    await f.admin.query("select id from weft.assistant_confirmations where id=$1 for update", [id]);
    const result = Promise.allSettled([
      phase === "expires_at"
        ? approve()
        : phase === "approved_until"
          ? bind(id)
          : t2(id, call, (c) => rootEffect(c, call)),
    ]);
    try {
      await expect
        .poll(
          async () =>
            Number(
              (
                await f.admin.query(
                  "select count(*) as n from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))",
                )
              ).rows[0].n,
            ),
          { timeout: 2000, interval: 10 },
        )
        .toBeGreaterThan(0);
      await f.admin.query(
        `update weft.assistant_confirmations set ${phase}=clock_timestamp() where id=$1`,
        [id],
      );
    } finally {
      await f.admin.query("commit");
    }
    const [outcome] = await result;
    if (phase === "expires_at")
      expect(outcome).toMatchObject({ status: "fulfilled", value: { state: "expired" } });
    else expect(outcome).toMatchObject({ status: "rejected", reason: denied });
    if (call) await fail(call);
  }
});

it("leaves a one-child request bound until the root records its own fact", async () => {
  const id = await approved(),
    call = await bind(id),
    child = randomUUID();
  await t2(id, call, async (c) => {
    await rootEffect(c, call);
    await openChild(c, child, call, f.contact);
    await c.query("select weft.contact_set_status($1,$2,$3)", [child, f.contact, lost]);
    await finish(c, child, false);
    // Only a still-bound root can recover this input, even inside the transaction.
    expect(
      (await c.query("select weft.confirmed_input($1) as input", [call])).rows[0].input,
    ).toEqual(batch().input);
    await finish(c, call, true);
  });
  await committed(id, [null, 0]);
});

it("checks for stale targets under the root writer lock after binding", async () => {
  const target = await contact("Before"),
    id = await approved(batch([target])),
    call = await bind(id, bulk, target);
  await f.admin.query("update weft.contacts set name='After' where id=$1", [target]);
  await expect(t2(id, call, (c) => rootEffect(c, call, [target]))).rejects.toMatchObject({
    code: "42501",
    message: "review changed",
  });
  await fail(call);
  expect((await state(id)).state).toBe("failed");
});

it("keeps approvals on different connections separate for the same person and session", async () => {
  const grant = await fixtureCredential(f.admin, f.company, f.web.id);
  const id = await approved(),
    call = await bind(id);
  const second = await request(batch(), grant.actor);
  const review = await view(second);
  if (review.state !== "pending" || !review.nonce) throw new Error("Missing challenge");
  await reviewConfirmation(f.business, f.company, f.web, second, {
    decision: "approved",
    nonce: review.nonce,
    digest: review.digest,
  });
  await expect(t2(second, call, (c) => rootEffect(c, call))).rejects.toMatchObject(denied);
  await expect(
    proven(second, (c) => c.query("select weft.confirmed_input($1)", [call])),
  ).rejects.toMatchObject(denied);
  await fail(call);
  await execute(second);
  await committed(second, [null, 0]);
});

it("caps outstanding requests without orphaned bell entries or attempts", async () => {
  const pages = await Promise.all([pending(), pending(), pending()]);
  await expect(request(batch())).rejects.toMatchObject({ code: "54000" });
  expect((await readNotifications(f.business, f.company, f.web)).rows).toHaveLength(3);
  for (const { id, decision } of pages) {
    expect((await state(id)).root_call).toBeNull();
    await reviewConfirmation(f.business, f.company, f.web, id, { ...decision, decision: "denied" });
  }
});

it("identifies a key in the review and the recipient’s bell", async () => {
  const key = await fixtureCredential(f.admin, f.company, f.web.id, "write", "key");
  const id = await request(batch([await contact("Key review")]), key.actor);
  expect(await view(id)).toMatchObject({
    label: "Demo",
    assistantKind: "key",
    actorName: "Demo Owner",
  });
  const bell = await readNotifications(f.business, f.company, f.web);
  expect(
    bell.rows.find((n) => n.kind === "assistant_confirmation" && n.confirmation === id),
  ).toMatchObject({ assistantLabel: "Demo", assistantKind: "key", actorName: "Demo Owner" });
});

it("ignores the invitation clock after binding but rechecks logout before the writer", async () => {
  const id = await approved(),
    call = await bind(id);
  await f.admin.query(
    "update weft.assistant_confirmations set expires_at=now(),approved_until=now() where id=$1",
    [id],
  );
  await expect(
    t2(id, call, async (c) => {
      await rootEffect(c, call);
      throw new Error("past invitation");
    }),
  ).rejects.toThrow("past invitation");
  await expect(
    t2(id, call, async (c) => {
      await f.admin.query("delete from weft_auth.sessions where token=$1", [
        f.web.credential.session,
      ]);
      await rootEffect(c, call);
    }),
  ).rejects.toMatchObject(denied);
  await fail(call);
  expect((await state(id)).state).toBe("failed");
});
