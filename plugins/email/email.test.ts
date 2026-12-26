// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { parseMail } from "./src/inbound.ts";
import { firstMessage, reply } from "./src/send.ts";

it("threads mail and rejects unsafe headers", () => {
  const mail = {
    kind: "message",
    from: "a@example.test",
    to: "b@example.test",
    messageId: "<a@example.test>",
    subject: "Price",
    body: "Hello",
    attachment: { name: "notes.txt", data: "YWJj" },
    secret: "hidden",
  };
  const parsed = parseMail(mail);
  if (parsed.kind !== "message") throw new Error();
  expect(parsed).not.toHaveProperty("secret");
  const answer = reply({
    ...parsed,
    attachment: mail.attachment,
    from: parsed.to,
    to: parsed.from,
    parent: parsed.id,
    root: parsed.id,
    id: "<b@example.test>",
  });
  expect(answer).toMatchObject({
    subject: "Re: Price",
    references: [parsed.id],
    to: mail.from,
    attachment: mail.attachment,
  });
  expect(parseMail({ ...answer, kind: "message" })).toMatchObject({
    parents: [parsed.id, parsed.id],
  });
  for (const change of [
    { from: "a@example.test\n" },
    { attachment: { ...mail.attachment, data: "?" } },
  ])
    expect(() => parseMail({ ...mail, ...change })).toThrow();
});

it("normalizes gateway headers, references, multiple files and quoted replies", () => {
  const mail = {
    kind: "message",
    from: "o'brien@example.test",
    to: "sales@example.test",
    messageId: "<id$!@example.test>",
    subject: "A\tB",
    body: "",
    attachments: ["Quote (1).pdf", "Invoice n.12.pdf", "../a,b's.pdf"].map((name) => ({
      name,
      data: "YWJj",
    })),
    references: [...Array(55).fill("<id@example.test>"), "broken"],
  };
  const parsed = parseMail(mail);
  if (parsed.kind !== "message") throw new Error();
  expect(parsed.authenticated).toBe(false);
  expect(parsed.subject).toBe("A B");
  expect(parsed.parents).toHaveLength(49);
  expect(parsed.attachments.map((x) => x.name)).toEqual([
    "Quote (1).pdf",
    "Invoice n.12.pdf",
    "_a,b's.pdf",
  ]);
  expect(parseMail({ ...mail, body: "x".repeat(10001) })).toMatchObject({
    body: "x".repeat(9996) + "\n[…]",
  });
});

it("normalizes generated controls, malformed IDs and international mail", () => {
  for (let n = 0; n < 512; n++) {
    const control = String.fromCharCode(n % 32);
    const mail = parseMail(
      {
        kind: "message",
        to: "sales@example.test",
        from: "josé@exämple.test",
        messageId: n % 2 ? undefined : "bad" + control,
        subject: "a" + control + "b" + "x".repeat(n * 3),
        references: ["bad", "<known@example.test>"],
        inReplyTo: "<known@example.test>",
        body: "a\0b",
      },
      "<event@inbound.invalid>",
    );
    if (mail.kind !== "message") throw new Error();
    expect(mail).toMatchObject({
      from: "josé@xn--exmple-cua.test",
      id: "<event@inbound.invalid>",
      parents: [],
      body: "ab",
    });
    expect(mail.subject.startsWith("a b")).toBe(true);
    expect(mail.subject.length).toBeLessThanOrEqual(998);
  }
});

it("builds a first message with a measured quote PDF limit while keeping reply strict", () => {
  const largePdf = Buffer.alloc(60_000, 0x25).toString("base64");
  expect(() =>
    reply({
      from: "shop@example.test",
      to: "customer@example.test",
      id: "<r1@example.test>",
      parent: "<p1@example.test>",
      root: "<p1@example.test>",
      subject: "Quote",
      body: "Reply",
      attachment: { name: "quote-r1.pdf", data: largePdf },
    }),
  ).toThrow("Invalid attachment");
  const sent = firstMessage(
    {
      from: "shop@example.test",
      to: "customer@example.test",
      id: "<q1@example.test>",
      subject: "Quote 2026-0001",
      body: "Please find your quote attached.",
      attachment: { name: "2026-0001-r1.pdf", data: largePdf },
    },
    699_052,
  );
  expect(sent).toEqual({
    from: "shop@example.test",
    to: "customer@example.test",
    messageId: "<q1@example.test>",
    subject: "Quote 2026-0001",
    body: "Please find your quote attached.",
    attachment: { name: "2026-0001-r1.pdf", data: largePdf },
  });
  expect("inReplyTo" in sent).toBe(false);
  expect("references" in sent).toBe(false);
  const tooLarge = Buffer.alloc(524_290, 0x25).toString("base64");
  expect(() =>
    firstMessage(
      {
        from: "shop@example.test",
        to: "customer@example.test",
        id: "<q2@example.test>",
        subject: "Quote 2026-0001",
        body: "Too big",
        attachment: { name: "2026-0001-r1.pdf", data: tooLarge },
      },
      699_052,
    ),
  ).toThrow("Invalid attachment");
});
