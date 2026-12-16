// SPDX-License-Identifier: AGPL-3.0-only

import { execFile } from "node:child_process";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import type { RequestOptions } from "node:https";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { generateVAPIDKeys } from "web-push";
import { assistantFixture } from "../../src/assistant-demo.ts";
import { changeAssistants } from "../../src/assistants.ts";
import {
  deliverPendingEffects,
  INDEXER_ROLE,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mailAdapter,
  pushDevices,
  readContactStatuses,
  readNotifications,
  removePushDevice,
  resetLinkKey,
  subscribePush,
  withCompany,
} from "../../src/index.ts";
import { deliverPush } from "../../src/push-worker.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";
import { requestConfirmation } from "./confirmation-request.ts";

let db: TestDatabase;
let f: Awaited<ReturnType<typeof assistantFixture>>;
const origin = "https://weft.example.test";
const vapid = { subject: origin, ...generateVAPIDKeys() };
const host = "web.push.apple.com";
const subscription = () => ({
  label: "Phone",
  locale: "it",
  endpoint: `https://${host}/${randomUUID()}`,
  p256dh: createECDH("prime256v1").generateKeys("base64url"),
  auth: randomBytes(16).toString("base64url"),
});
const register = (input = subscription(), actor = f.web) =>
  subscribePush(f.business, f.company, actor, input);
const request = async () => {
  const status = (await readContactStatuses(f.business, f.company, f.web)).find(
    (s) => s.type === "lost",
  );
  return requestConfirmation(f.assistant, f.company, f.actor, {
    action: "core.contact.status_changed_many",
    target: f.contact,
    input: { contacts: [f.contact], status: status?.id ?? "" },
  });
};
const queue = async () =>
  Number((await f.admin.query("select count(*) from weft.push_queue")).rows[0].count);
const post = vi.fn(async (_options: RequestOptions, _body: Buffer) => 201);
const send = (resolve = async (_host: string) => ["2606:4700:4700::1111"]) =>
  deliverPush(db.pool(JOBS_ROLE), f.company, vapid, { resolve, post });

beforeEach(async () => {
  post.mockClear();
  db = await createTestDatabase();
  f = await assistantFixture(db);
});
afterEach(async () => {
  await db.drop();
});

it("sends a link-only email through the worker and encrypts the push for a pinned socket", async () => {
  const input = subscription();
  await register({ ...input, locale: "en" });
  await changeAssistants(f.business, f.company, f.web, { locale: "it" });
  const id = await request();
  const mail = vi.fn(async () => randomUUID());
  await deliverPendingEffects(
    db.pool(JOBS_ROLE),
    f.company,
    mailAdapter(
      { allowList: ["owner@example.test"] },
      { send: mail },
      resetLinkKey(randomBytes(32).toString("hex")),
      { appUrl: origin },
    ),
  );
  expect(mail).toHaveBeenCalledWith(
    {
      to: "owner@example.test",
      subject: "C’è una richiesta dal tuo assistente",
      text: `C’è una richiesta dal tuo assistente\n\n${origin}/confirm/${id}`,
    },
    expect.anything(),
  );
  await send();
  expect(post).toHaveBeenCalledTimes(1);
  const call = post.mock.calls[0];
  if (!call) throw new Error("Missing delivery");
  const [options, body] = call;
  expect(options).toMatchObject({
    hostname: host,
    servername: host,
    rejectUnauthorized: true,
    agent: false,
    port: 443,
    method: "POST",
    headers: { "Content-Encoding": "aes128gcm", Authorization: expect.stringMatching(/^vapid /) },
  });
  expect(body.includes(id)).toBe(false);
  const resolved = vi.fn();
  options.lookup?.(host, {}, resolved);
  expect(resolved).toHaveBeenCalledWith(null, "2606:4700:4700::1111", 6);
  expect(await queue()).toBe(0);
});

it.each(["remove", "replace", "decide", "sign out", "reset", "deactivate"])(
  "drops a claimed notice after %s during DNS",
  async (change) => {
    const input = subscription();
    const device = await register(input);
    const id = await request();
    expect(await queue()).toBe(1);
    await send(async () => {
      if (change === "remove") await removePushDevice(f.business, f.company, f.web, device ?? "");
      if (change === "replace") await register(input);
      if (change === "decide")
        await f.admin.query("update weft.assistant_confirmations set state='denied' where id=$1", [
          id,
        ]);
      if (change === "sign out")
        await f.admin.query("delete from weft_auth.sessions where user_id=$1", [f.web.id]);
      if (change === "reset")
        await withCompany(f.runtime, f.company, (client) =>
          client.query(
            "update weft_auth.users set credential_version=credential_version+1 where id=$1",
            [f.web.id],
          ),
        );
      if (change === "deactivate")
        await withCompany(db.pool(MIGRATOR_ROLE), f.company, (client) =>
          client.query("update weft_auth.users set deactivated_at=now() where id=$1", [f.web.id]),
        );
      return ["2606:4700:4700::1111"];
    });
    expect(post).not.toHaveBeenCalled();
    expect(await queue()).toBe(0);
    if (!["replace", "decide"].includes(change))
      expect((await f.admin.query("select id from weft.push_devices")).rows).toEqual([]);
  },
);

it("permits five web sessions and refuses a sixth or an assistant", async () => {
  for (let i = 0; i < 5; i++)
    await register(subscription(), {
      ...f.web,
      credential: { kind: "web", session: await openFullSession(db, f.web.id) },
    });
  expect(await pushDevices(f.business, f.company, f.web)).toHaveLength(5);
  await expect(register()).rejects.toMatchObject({ code: "54000" });
  await expect(
    subscribePush(f.assistant, f.company, f.actor, subscription()),
  ).rejects.toMatchObject({ code: "42501" });
  await request();
  expect(await queue()).toBe(5);
});

it("drops overflow independently of email and the bell", async () => {
  const device = await register();
  await f.admin.query(
    `with requests as (
    insert into weft.assistant_confirmations(company_id,connection,state,created_at)
    select $1,$2,'expired',now()-interval '2 days' from generate_series(1,1000) returning id)
    insert into weft.push_queue(company_id,confirmation,device) select $1,id,$3 from requests`,
    [f.company, f.connection, device],
  );
  const id = await request();
  expect(await queue()).toBe(1000);
  expect((await readNotifications(f.business, f.company, f.web)).rows[0]).toMatchObject({
    confirmation: id,
  });
  expect((await f.admin.query("select * from weft.notification_emails")).rowCount).toBe(1);
});

it("refuses mixed DNS answers, retries once and never follows redirects", async () => {
  await register();
  await request();
  await send(async () => ["2606:4700:4700::1111", "::1"]);
  expect(post).not.toHaveBeenCalled();
  expect(await queue()).toBe(1);
  await f.admin.query("update weft.push_queue set available=now()");
  post.mockResolvedValueOnce(503);
  await send();
  expect(await queue()).toBe(0);
  await request();
  post.mockResolvedValueOnce(307);
  await send();
  expect(post).toHaveBeenCalledTimes(2);
  expect(await queue()).toBe(0);
});

it("runs without mail and leaves the bell and push available", async () => {
  await register();
  const id = await request();
  await promisify(execFile)(process.execPath, ["src/cli.ts", "work", "--once"], {
    env: {
      WEFT_JOBS_DATABASE_URL: db.urlFor(JOBS_ROLE),
      WEFT_INDEXER_DATABASE_URL: db.urlFor(INDEXER_ROLE),
      WEFT_COMPANY_ID: f.company,
      WEFT_SMTP_PASSWORD: "",
    },
  });
  expect(
    (
      await f.admin.query(
        "select state from weft.external_effects where payload->>'template'='assistant_confirmation'",
      )
    ).rows,
  ).toEqual([{ state: "failed" }]);
  expect((await readNotifications(f.business, f.company, f.web)).rows[0]).toMatchObject({
    confirmation: id,
  });
  await send();
  expect(post).toHaveBeenCalledOnce();
});

it.each([403, 404, 410])(
  "retires a device on %i and records only the host and status",
  async (status) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await register();
      await request();
      post.mockResolvedValueOnce(status);
      await send();
      expect(log).toHaveBeenCalledWith("Push delivery failed", host, status);
      expect(await queue()).toBe(0);
      expect(await pushDevices(f.business, f.company, f.web)).toHaveLength(0);
    } finally {
      log.mockRestore();
    }
  },
);
