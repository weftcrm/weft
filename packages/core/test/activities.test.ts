// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { ActivityInputError, activityInput, adjacentAgendaDay, agendaDay } from "../src/index.ts";

const call = {
  kind: "call",
  title: "Richiamare",
  localTime: "2030-01-03T08:15",
  assignee: null,
};

it("validates activity kind, assignee, civil dates and the browser title limit", () => {
  expect(activityInput({ ...call, outcome: "reached" }).outcome).toBe("reached");
  expect(activityInput({ ...call, outcome: "" })).toEqual(call);
  expect(() => activityInput({ ...call, outcome: "free text" })).toThrow(
    new ActivityInputError("choice"),
  );
  expect(activityInput({ ...call, title: "  Ri\tchiamare\u009f " })).toEqual(call);
  expect(activityInput({ ...call, title: "😀".repeat(100) }).title.length).toBe(200);
  expect(() => activityInput({ ...call, title: "😀".repeat(101) })).toThrow(
    new ActivityInputError("title"),
  );
  expect(() => activityInput({ ...call, kind: "task" })).toThrow(new ActivityInputError("choice"));
  expect(() => activityInput({ ...call, localTime: "2030-01-03T24:00" })).toThrow(
    new ActivityInputError("time"),
  );
  expect(() => activityInput({ ...call, localTime: "2030-02-29T08:15" })).toThrow(
    new ActivityInputError("time"),
  );
  expect(agendaDay("2032-02-29")).toBe("2032-02-29");
  expect(adjacentAgendaDay("2032-02-29", 1)).toBe("2032-03-01");
  expect(adjacentAgendaDay("2032-02-29", -1)).toBe("2032-02-28");
  expect(adjacentAgendaDay("1900-01-01", -1)).toBeNull();
});
