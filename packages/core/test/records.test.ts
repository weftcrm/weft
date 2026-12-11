// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { ActionDeniedError, RecordInputError, recordCommand } from "../src/index.ts";

it("keeps JSON numeric precision and refuses malformed record commands", () => {
  const id = "008cb4fd-506a-4612-8736-b157412056c7";
  const request = (input: Record<string, unknown>) => recordCommand((name) => input[name]);
  const data = '{"amount":9007199254740993}';
  expect(request({ operation: "change", target: id, data })).toEqual({
    operation: "change",
    target: id,
    data,
  });
  expect(() => request({ operation: "change", target: "missing", data })).toThrow(
    ActionDeniedError,
  );
  expect(() =>
    request({ operation: "create", versionId: id, siteId: id, data: { amount: 1 } }),
  ).toThrow(RecordInputError);
  expect(() => request({ operation: "__proto__" })).toThrow(ActionDeniedError);
});
