// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { page } from "./src/backfill.ts";
import { events, project } from "./src/leads.ts";

it("discards unmapped and health answers", () => {
  const data = {
    id: "1",
    form_id: "2",
    created_time: "2026-01-01",
    field_data: ["x", "y", "z"].map((name) => ({
      name,
      values: [name === "z" ? "test" : "discard"],
    })),
  };
  const result = project(data, "1", "2", { x: "health", z: "city" });
  expect(result).toMatchObject({ health: true, review: ["y"], values: { city: "test" } });
  expect(JSON.stringify(result)).not.toContain("discard");
  expect(() => project(data, "1", "3", {})).toThrow();
});
it("preserves valid siblings and follows only opaque cursors", () => {
  const value = { page_id: "1", form_id: "2", leadgen_id: "3" };
  expect(
    events(
      Buffer.from(
        JSON.stringify({
          object: "page",
          entry: [{ id: "1", changes: [{ field: "leadgen" }, { field: "leadgen", value }] }],
        }),
      ),
    ),
  ).toEqual({ rows: [{ page: "1", form: "2", lead: "3" }], failed: true });
  const data = {
    data: [{ id: "3" }],
    paging: { next: "https://example.test", cursors: { after: "abc" } },
  };
  expect(page(data, null)).toEqual({ ids: ["3"], cursor: "abc" });
  expect(() => page(data, "abc")).toThrow();
});

it("keeps the decimal spelling of numeric Page IDs", () => {
  const raw = Buffer.from(
    '{"object":"page","entry":[{"id":123,"changes":[{"field":"leadgen","value":{"page_id":123,"form_id":1,"leadgen_id":99000000000000001}}]}]}',
  );
  expect(events(raw).rows[0]?.lead).toBe("99000000000000001");
});

it("quarantines a mismatched Page instead of trusting the inner ID", () => {
  const value = { page_id: "1", form_id: "2", leadgen_id: "3" };
  expect(
    events(
      Buffer.from(
        JSON.stringify({
          object: "page",
          entry: [{ id: "4", changes: [{ field: "leadgen", value }] }],
        }),
      ),
    ),
  ).toEqual({ rows: [], failed: true });
});
it("keeps imperfect answers separate from usable contact fields", () => {
  const projected = project(
    {
      id: "1",
      form_id: "2",
      created_time: "2026-01-01",
      field_data: [
        { name: "city", values: ["   "] },
        { name: "long", values: ["x".repeat(501)] },
        { name: "bad", values: 123 },
        { name: "phone", values: ["1234"] },
      ],
    },
    "1",
    "2",
    { city: "city", long: "interest", bad: "email", phone: "phone" },
  );
  expect(projected.values).toEqual({ phone: "1234" });
  expect(projected.invalid).toEqual({ interest: "x".repeat(501), email: "123" });
});
