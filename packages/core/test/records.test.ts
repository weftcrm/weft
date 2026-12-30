// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { ActionDeniedError, RecordInputError, recordCommand } from "../src/index.ts";
import { recordJsonBytes, recordProblemFromDatabase } from "../src/record-json.ts";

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

it("counts compact UTF-8 bytes and bounds decimal expansion without rounding", () => {
  const limits = {
    schemaBytes: 16_384,
    dataBytes: 16_384,
    jsonDepth: 24,
    jsonInputFactor: 8,
    numericIntegerDigits: 15,
    numericScale: 15,
  };
  const measure = (raw: string) => recordJsonBytes(raw, limits, "dataBytes");
  expect(measure('{\r\n "value": [-0.00, 1.23400e2, "\u00e8😀", true] }')).toBe(
    Buffer.byteLength('{"value":[0,123.4,"è😀",true]}'),
  );
  const edge = "[999999999999999.999999999999999,0.000000000000001]";
  expect(measure(edge)).toBe(Buffer.byteLength(edge));
  expect(measure("1e-15")).toBe(17);
  for (const raw of ["1e131000", "1000000000000000", "0.0000000000000001", "1e-16"]) {
    expect(() => measure(raw)).toThrow(new RecordInputError("json"));
  }
  expect(() => measure(`${"[".repeat(24)}0${"]".repeat(24)}`)).toThrow(
    new RecordInputError("limit"),
  );
});

it("maps PostgreSQL program and stack limits to a controlled record refusal", () => {
  for (const code of ["54000", "54001"]) {
    expect(recordProblemFromDatabase({ code })).toBe("limit");
  }
  expect(recordProblemFromDatabase({ code: "22023", message: "record_json" })).toBe("json");
  expect(recordProblemFromDatabase({ code: "XXX" })).toBeUndefined();
});

it("tells a name in use and a name of plugins apart from one that is not valid", () => {
  const problem = (hint?: string) =>
    recordProblemFromDatabase({ code: "22023", message: "record_name", hint });
  expect(problem()).toBe("name");
  expect(problem("record_name_taken")).toBe("name_taken");
  expect(problem("record_name_reserved")).toBe("name_reserved");
});

it("publishes over the version that the draft started from", () => {
  const id = "008cb4fd-506a-4612-8736-b157412056c7";
  const publish = (expectedVersion?: unknown) =>
    recordCommand(
      (name) => ({ operation: "publish", target: id, schema: "{}", expectedVersion })[name],
    );
  expect(publish()).toEqual({ operation: "publish", target: id, schema: "{}" });
  expect(publish(id)).toMatchObject({ expectedVersion: id });
  expect(() => publish("1")).toThrow(ActionDeniedError);
});
