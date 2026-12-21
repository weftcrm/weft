// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { parseMail } from "./src/inbound.ts";
import { reply } from "./src/send.ts";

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
    { subject: "test\r\nBcc: other" },
    { from: "a@example.test\n" },
    { inReplyTo: "bad" },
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
