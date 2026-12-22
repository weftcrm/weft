// SPDX-License-Identifier: AGPL-3.0-only
import { expect, test } from "vitest";
import { approved, events } from "./src/channel.ts";

const body = JSON.stringify({
  entry: [
    {
      id: "1",
      changes: [
        {
          field: "messages",
          value: {
            metadata: { phone_number_id: "2" },
            messages: [
              { id: "a", from_user_id: "opaque", type: "text", text: { body: "SÌ\0" } },
              { id: "b", from: "123", type: "document", document: { id: "456" } },
              { id: "c", type: "future" },
            ],
            statuses: [{ id: "d", status: "read" }],
          },
        },
      ],
    },
  ],
});
test("normalizes messages and receipts without interpreting consent", () => {
  const batch = events(JSON.parse(body));
  expect(batch).toMatchObject([
    { kind: "receipt", state: "read" },
    { user: "opaque", phone: "", body: "SÌ�" },
    { media: "456" },
    { kind: "unprocessed", payload: { id: "c" } },
  ]);
});
test("offers only approved translations", () => {
  expect(
    approved({
      data: ["APPROVED", "PAUSED", "REJECTED"].map((status) => ({
        name: "hello",
        language: "it",
        status,
      })),
    }),
  ).toEqual([{ name: "hello", language: "it" }]);
});
test("binds named, positional and button parameters to the approved revision", async () => {
  const { compose, definitions } = await import("./src/channel.ts");
  const t = {
    name: "appointment",
    language: "it",
    status: "APPROVED",
    components: [
      { type: "HEADER", format: "TEXT", text: "{{nome}}" },
      { type: "BODY", text: "{{1}} / {{2}}" },
      {
        type: "BUTTONS",
        buttons: [{ type: "URL", text: "Details", url: "https://example.test/{{1}}" }],
      },
    ],
  };
  const def = definitions({ data: [t] })[0]!;
  const input = {
    name: t.name,
    language: t.language,
    revision: def.revision,
    values: { "0.nome": "Ada", "1.1": "Monday", "1.2": "Morning", "2.1": "path" },
  };
  expect(compose(def, input).components).toMatchObject([
    { type: "header", parameters: [{ parameter_name: "nome", text: "Ada" }] },
    { type: "body", parameters: [{ text: "Monday" }, { text: "Morning" }] },
    { type: "button", sub_type: "url", index: "0", parameters: [{ text: "path" }] },
  ]);
  expect(() => compose(def, { ...input, values: { ...input.values, "1.2": " " } })).toThrow();
  expect(() => compose(def, { ...input, revision: "changed" })).toThrow();
  const pdf = definitions({
    data: [{ ...t, components: [{ type: "HEADER", format: "DOCUMENT" }] }],
  })[0]!;
  expect(() =>
    compose(pdf, { ...input, revision: pdf.revision }, { type: "image", id: "1" }),
  ).toThrow();
  expect(
    compose(pdf, { ...input, revision: pdf.revision }, { type: "document", id: "1" }).components,
  ).toMatchObject([{ parameters: [{ document: { id: "1" } }] }]);
});
