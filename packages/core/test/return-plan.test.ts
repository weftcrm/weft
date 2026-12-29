// SPDX-License-Identifier: AGPL-3.0-only
// The rules of the return rehearsal that need no database: which pair of releases it takes, what
// counts as a break, and what a declaration may excuse. The rehearsal itself runs in CI
// (test/return/rehearse.ts).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/manifest.ts";
import { choosePair, type History } from "./return/pair.ts";
import { judge, planReturn, readExceptions, type Snapshot } from "./return/plan.ts";

/** Versions of main, oldest first: each one with the migrations it ships. */
function history(...versions: Record<string, string>[]): History {
  return {
    parent: (commit) => (Number(commit) > 0 ? String(Number(commit) - 1) : undefined),
    migrations: (commit) =>
      Object.entries(versions[Number(commit)] ?? {}).map(([name, blob]) => ({ name, blob })),
  };
}
const one = { "0001_a": "a" };
const two = { ...one, "0002_b": "b" };

describe("the pair", () => {
  it("is the last version of main when the change adds a migration", () => {
    expect(choosePair(history(one, one, two), "2", new Set())).toMatchObject({
      previous: "1",
      newer: ["0002_b"],
    });
  });

  it("goes back to before the newest migration when the change adds none", () => {
    expect(choosePair(history(one, one, two, two, two), "4", new Set())).toMatchObject({
      previous: "1",
      newer: ["0002_b"],
    });
  });

  it("stays on the last version when that migration has no direct return", () => {
    expect(choosePair(history(one, two, two), "2", new Set(["0002_b"]))).toMatchObject({
      previous: "1",
      newer: [],
    });
  });

  it("does not skip a new migration that is declared", () => {
    expect(choosePair(history(one, two), "1", new Set(["0002_b"]))).toMatchObject({
      previous: "0",
      newer: ["0002_b"],
    });
  });

  it("refuses a changed migration and a history that was not fetched", () => {
    expect(() => choosePair(history(one, { "0001_a": "z" }), "1", new Set())).toThrow(
      "0001_a is already on main",
    );
    expect(() => choosePair(history(one), "0", new Set())).toThrow("fetch the whole history");
    expect(() => choosePair(history(one, one), "1", new Set())).toThrow("fetch the whole history");
  });
});

type Entry = Snapshot["catalog"][number];
const entry = (kind: string, name: string, checksum = "1", attributes?: unknown[]): Entry => ({
  kind,
  name,
  checksum,
  attributes: attributes ? JSON.stringify(attributes) : null,
});
const base = [entry("relation", "weft.jobs"), entry("function", "weft.ping()", "1", ["sql"])];
const grant = "weft_business function weft.ping(): EXECUTE";
const snapshots = (catalog: Entry[], grants = [grant]): Snapshot[] => [
  { migration: "0001_a", catalog: base, grants: [grant] },
  { migration: "0002_b", catalog, grants },
];

describe("the comparison of the catalogs", () => {
  it("lets additions and new bodies through, for the approval to name", () => {
    const plan = planReturn(
      snapshots(
        [
          entry("relation", "weft.jobs"),
          entry("column", "weft.jobs.note"),
          entry("function", "weft.ping()", "2", ["sql"]),
          entry("function", "weft.pong()"),
        ],
        [grant, "weft_business function weft.pong(): EXECUTE"],
      ),
    );
    expect(plan).toMatchObject({
      added: [{ kind: "column", name: "weft.jobs.note" }],
      functions: [{ signature: "weft.pong()" }],
      replaced: [{ signature: "weft.ping()", from: "1", to: "2" }],
      grants: [{ role: "weft_business", grant: "function weft.pong(): EXECUTE" }],
      breaks: [],
    });
    expect(plan.changed["function weft.ping()"]).toBe("0002_b");
  });

  it.each([
    ["a removed function", [entry("relation", "weft.jobs")], "function weft.ping()", "is removed"],
    [
      "a changed attribute",
      [entry("relation", "weft.jobs"), entry("function", "weft.ping()", "1", ["plpgsql"])],
      "function weft.ping()",
      "changes",
    ],
    [
      "another form of a function",
      [...base, entry("function", "weft.ping(p_at date)")],
      "function weft.ping(p_at date)",
      "adds another form",
    ],
    [
      "a changed table",
      [entry("relation", "weft.jobs", "2"), ...base.slice(1)],
      "relation weft.jobs",
      "changes",
    ],
  ])("names %s and its migration", (_, catalog, object, problem) => {
    const { breaks } = planReturn(snapshots(catalog));
    expect(breaks).toEqual([
      { migration: "0002_b", object, problem: expect.stringContaining(problem) },
    ]);
  });

  it("names a grant that the previous program loses or does not know", () => {
    const { breaks } = planReturn(snapshots(base, ["weft_business relation weft.jobs: SELECT"]));
    expect(breaks.map(({ object }) => object).sort()).toEqual([
      "grant weft_business function weft.ping(): EXECUTE",
      "grant weft_business relation weft.jobs: SELECT",
    ]);
  });

  it("forgets what a later migration takes back, and blames the last one that changed it", () => {
    const [first, second] = snapshots([entry("relation", "weft.jobs")]) as [Snapshot, Snapshot];
    expect(planReturn([first, second, { ...first, migration: "0003_c" }]).breaks).toEqual([]);
    const other = [entry("relation", "weft.jobs"), entry("function", "weft.ping()", "3", ["c"])];
    expect(
      planReturn([first, second, { ...second, migration: "0003_c", catalog: other }]).breaks[0]
        ?.migration,
    ).toBe("0003_c");
  });
});

describe("a declared step", () => {
  const broken = [{ migration: "0002_b", object: "function weft.ping()", problem: "is removed" }];
  const declaration = {
    migration: "0002_b",
    way: "bridge",
    breaks: ["function weft.ping()"],
    reason: "The previous program calls a function that is gone.",
  };
  const read = (...list: unknown[]) => readExceptions(JSON.stringify(list), ["0001_a", "0002_b"]);

  it("blocks without a declaration, and says which migration and which function", () => {
    const { result, lines } = judge(broken, [], ["0002_b"]);
    expect(result).toBe("blocked");
    expect(lines[0]).toBe("0002_b breaks the return: function weft.ping() is removed.");
  });

  it("passes when it names every break, and says how to go back", () => {
    const { result, lines } = judge(broken, read(declaration), ["0002_b"]);
    expect(result).toBe("declared");
    expect(lines[0]).toContain("Go back by bridge");
  });

  it("blocks when a break is missing from it, or is not there any more", () => {
    const more = [...broken, { ...broken[0], object: "relation weft.jobs" }] as typeof broken;
    expect(judge(more, read(declaration), ["0002_b"]).result).toBe("blocked");
    expect(judge([], read(declaration), ["0002_b"])).toMatchObject({
      result: "blocked",
      lines: [expect.stringContaining("does not find that break")],
    });
  });

  it("says nothing about other steps", () => {
    expect(judge([], read(declaration), ["0003_c"]).result).toBe("return");
  });

  it.each([
    [{ ...declaration, way: "hope" }],
    [{ ...declaration, breaks: [] }],
    [{ ...declaration, reason: "Because" }],
    [{ ...declaration, migration: "0009_z" }],
  ])("is refused when it is not complete", (wrong) => {
    expect(() => read(wrong)).toThrow();
    expect(() => read(declaration, declaration)).toThrow("Two return exceptions");
  });

  it("is valid in this repository", () => {
    const text = readFileSync(new URL("../return-exceptions.json", import.meta.url), "utf8");
    const names = MIGRATIONS.map(({ name }) => name);
    expect(() => readExceptions(text, names)).not.toThrow();
  });
});
