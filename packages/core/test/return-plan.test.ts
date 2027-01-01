// SPDX-License-Identifier: AGPL-3.0-only
// The rules of the return rehearsal that need no database: which pair of releases it takes, what
// counts as a break, what a declaration may excuse, and what a result proves. The rehearsal itself
// runs in CI (test/return/rehearse.ts).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/manifest.ts";
import { CHECKS, expected, problemsOf, type Result, settle, trace } from "./return/checks.ts";
import { choosePair, gitHistory, type History, identityProblem, pairOf } from "./return/pair.ts";
import { paperProtocol, submitPaper } from "./return/paper.ts";
import {
  type Declaration,
  judge,
  planReturn,
  readDeclarations,
  type Snapshot,
  type Touched,
} from "./return/plan.ts";
import { bytesOf, type Column, fits } from "./return/sizes.ts";
import { compare } from "./return/watch.ts";

/** Versions of main, oldest first: the migrations each one ships, and what it declares. */
type Version = Record<string, string>;
function history(versions: Version[], declared: (Declaration[] | undefined)[] = []): History {
  return {
    parent: (commit) => (Number(commit) > 0 ? String(Number(commit) - 1) : undefined),
    migrations: (commit) =>
      Object.entries(versions[Number(commit)] ?? {}).map(([name, blob]) => ({ name, blob })),
    declarations: (commit) => {
      const list = declared[Number(commit)];
      return list && JSON.stringify(list);
    },
  };
}
const one = { "0001_a": "a" };
const two = { ...one, "0002_b": "b" };
const closed = (migration: string): Declaration => ({
  migration,
  way: "restore",
  breaks: ["function weft.ping()"],
  reason: "The previous program calls a function that is gone.",
});

describe("the return driver's paper protocol", () => {
  const previous = [{ name: "0201_quote_editions" }];
  const accepted = "https://example.test/vendite/quotes/test?code=accepted";
  const file = new Blob(["test"], { type: "application/pdf" });
  const args = [accepted, "print", file, "digest"] as const;

  it("uses only the exact acceptance redirect on a release with the old form", async () => {
    const protocol = paperProtocol(previous);
    expect(protocol).toBe("upload");
    await submitPaper(
      protocol,
      async (data, headers) => {
        expect(headers).toEqual({});
        expect(data.get("print")).toBe("print");
        expect(data.get("confirmPrint")).toBe("print");
        expect(await (data.get("file") as Blob).text()).toBe("test");
        return Response.redirect(accepted, 303);
      },
      ...args,
    );
    for (const response of [
      Response.redirect(accepted, 302),
      Response.redirect(accepted.replace("accepted", "choose_print"), 303),
      Response.redirect(accepted.replace("test?", "other?"), 303),
      Response.json({ code: "accepted" }),
    ])
      await expect(submitPaper(protocol, async () => response, ...args)).rejects.toThrow(
        "redirect",
      );
  });

  it("never falls back to the old form on the review release", async () => {
    expect(paperProtocol(MIGRATIONS)).toBe("review");
    expect(() => paperProtocol([])).toThrow("Unrecognized");
    const calls: string[] = [];
    await expect(
      submitPaper(
        "review",
        async (_, headers) => {
          calls.push(headers["x-weft-review"] ?? "");
          return Response.redirect(accepted, 303);
        },
        ...args,
      ),
    ).rejects.toThrow("303");
    expect(calls).toEqual(["start"]);
  });

  it("requires both previews, fresh turns and confirmation of the last turn", async () => {
    const image = "data:image/jpeg;base64,AQ==";
    const pair = {
      pages: 2,
      confirmed: 0,
      turn: "first",
      scan: "digest",
      left: image,
      right: image,
    };
    for (const invalid of [
      { left: null },
      { right: null },
      { scan: "other" },
      { confirmed: 1 },
      { pages: 0 },
    ])
      await expect(
        submitPaper("review", async () => Response.json({ ...pair, ...invalid }), ...args),
      ).rejects.toThrow("Missing");
    const calls: unknown[] = [];
    const result = await submitPaper(
      "review",
      async (data, h) => {
        calls.push([h["x-weft-review"], h["x-weft-turn"], h["x-weft-confirm"], data.has("file")]);
        expect(h["x-weft-print"]).toBe("print");
        if (calls.length === 1) return Response.json(pair);
        if (calls.length === 2) return Response.json({ ...pair, confirmed: 1, turn: "second" });
        if (calls.length === 3)
          return Response.json({ pages: 2, confirmed: 2, turn: "summary", scan: "digest" });
        return Response.json({ code: "accepted" });
      },
      ...args,
    );
    expect(result).toBe(2);
    expect(calls).toEqual([
      ["start", "", undefined, true],
      ["next", "first", undefined, false],
      ["next", "second", undefined, false],
      ["accept", "summary", "summary", false],
    ]);
    let n = 0;
    await expect(
      submitPaper("review", async () => Response.json({ ...pair, confirmed: n++ }), ...args),
    ).rejects.toThrow("stale");
  });
});

describe("the pair", () => {
  it("is the last version of main when the change adds a migration", () => {
    expect(choosePair(history([one, one, two]), "2")).toMatchObject({
      previous: "1",
      newer: ["0002_b"],
      reason: expect.stringContaining("adds 0002_b"),
    });
  });

  it("goes back to before the newest migration when the change adds none", () => {
    expect(choosePair(history([one, one, two, two, two]), "4")).toMatchObject({
      previous: "1",
      newer: ["0002_b"],
      reason: expect.stringContaining("before 0002_b"),
    });
  });

  it("takes every migration of the last version that added some", () => {
    const three = { ...two, "0003_c": "c" };
    expect(choosePair(history([one, three, three]), "2")).toMatchObject({
      previous: "0",
      newer: ["0002_b", "0003_c"],
    });
    // One of them has no direct return, and it is not the last: the next change is still rehearsed.
    const main = [[], [closed("0002_b")], [closed("0002_b")]];
    expect(choosePair(history([one, three, three], main), "2")).toMatchObject({
      previous: "1",
      newer: [],
      reason: expect.stringContaining("main declares that 0002_b has no direct return"),
    });
  });

  it("does not skip a new migration that is declared", () => {
    expect(choosePair(history([one, two], [[], [closed("0002_b")]]), "1")).toMatchObject({
      previous: "0",
      newer: ["0002_b"],
    });
  });

  it("does not take a declaration back in time", () => {
    const versions = [one, two, two];
    const pair = (before: Declaration[] | undefined, now: Declaration[] | undefined) =>
      choosePair(history(versions, [undefined, before, now]), "2");
    expect(() => pair([], [closed("0002_b")])).toThrow("0002_b cannot be added");
    expect(() => pair([closed("0002_b")], [])).toThrow("0002_b cannot be removed");
    expect(() => pair([closed("0002_b")], undefined)).toThrow("0002_b cannot be removed");
    expect(() =>
      pair([closed("0002_b")], [{ ...closed("0002_b"), way: "bridge" } as Declaration]),
    ).toThrow("0002_b cannot be changed");
    // The first list is new as a whole. It cannot choose an easier pair for itself.
    expect(pair(undefined, [closed("0002_b")])).toMatchObject({ previous: "0", newer: ["0002_b"] });
  });

  it("refuses a changed migration and a history that was not fetched", () => {
    expect(() => choosePair(history([one, { "0001_a": "z" }]), "1")).toThrow(
      "0001_a is already on main",
    );
    expect(() => choosePair(history([one]), "0")).toThrow("fetch the whole history");
    expect(() => choosePair(history([one, one]), "1")).toThrow("fetch the whole history");
  });
});

describe("the pair in a real repository", () => {
  const root = mkdtempSync(join(tmpdir(), "weft-pair-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.test",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.test",
      },
    }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "--message", "x");
    return git("rev-parse", "HEAD");
  };
  const sql = (name: string) => `packages/core/migrations/${name}.sql`;
  const list = "packages/core/return-exceptions.json";

  it("follows main through the merge of a branch with several commits", () => {
    git("init", "--quiet", "--initial-branch=main");
    const first = commit({ [sql("0001_a")]: "a", "packages/core/migrations/README.md": "x" });
    const main = commit({ [sql("0002_b")]: "b", [list]: "[]" });
    git("switch", "--quiet", "--create", "work", first);
    commit({ "a.txt": "1" });
    commit({ "a.txt": "2" });
    git("switch", "--quiet", "--detach", main);
    git("merge", "--quiet", "--no-ff", "--no-gpg-sign", "--message", "merge", "work");
    const candidate = git("rev-parse", "HEAD");
    expect(pairOf(root)).toMatchObject({ previous: first, candidate, newer: ["0002_b"] });

    // The forged exception of a change without a migration.
    commit({ [list]: JSON.stringify([closed("0002_b")]) });
    expect(() => pairOf(root)).toThrow("0002_b cannot be added: that migration is already on main");
    git("reset", "--quiet", "--hard", candidate);
    git("mv", sql("0002_b"), sql("0003_b"));
    commit({});
    expect(() => pairOf(root)).toThrow("0002_b is already on main");
    git("reset", "--quiet", "--hard", candidate);
  });

  it("knows an image by what is in it", () => {
    const known = gitHistory(root);
    const [first, head] = [git("rev-parse", "HEAD~1^"), git("rev-parse", "HEAD")];
    const right = { commit: head, migrations: known.migrations(head) };
    expect(identityProblem(right, head, known)).toBeUndefined();
    // Another release under the name of this one.
    expect(identityProblem({ ...right, commit: first }, head, known)).toContain("the pair needs");
    expect(identityProblem({ ...right, commit: "" }, head, known)).toContain("no commit");
    // It claims the commit, and holds the migrations of another one.
    const less = { ...right, migrations: known.migrations(first) };
    expect(identityProblem(less, head, known)).toContain("no migration where");
    const [a, b] = right.migrations as [
      { name: string; blob: string },
      { name: string; blob: string },
    ];
    const other = { ...right, migrations: [a, { ...b, blob: a.blob }] };
    expect(identityProblem(other, head, known)).toContain("another content");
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
const touched = (some: Partial<Touched>): Touched => ({
  ...{ statements: [], anew: false, moved: 0, rows: 0, lost: 0, more: 0 },
  ...some,
});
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
    // A new table is an addition. Its privilege is not.
    const more = [...base, entry("relation", "weft.new")];
    expect(
      planReturn(snapshots(more, [grant, "weft_business table weft.new: SELECT"])),
    ).toMatchObject({
      added: [{ name: "weft.new" }],
      breaks: [{ problem: expect.stringContaining("only a runtime role on a new function") }],
    });
  });

  it("asks for a person where an approval is not enough", () => {
    const table = "weft.jobs";
    const details = [
      {
        kind: "constraint",
        name: "weft.jobs.short",
        table,
        definition: "CHECK (x)",
        harmless: false,
      },
      { kind: "column", name: "weft.jobs.note", table, definition: "text", harmless: true },
      {
        kind: "column",
        name: "weft.jobs.must",
        table,
        definition: "text, required",
        harmless: false,
      },
      {
        kind: "constraint",
        name: "weft.new.short",
        table: "weft.new",
        definition: "",
        harmless: false,
      },
    ];
    const catalog = [
      entry("relation", "weft.jobs"),
      entry("relation", "weft.new"),
      ...details.map(({ kind, name }) => entry(kind, name)),
      // Nothing is known about this one, so it counts.
      entry("trigger", "weft.jobs.late"),
      entry("function", "weft.ping()", "2", ["sql"]),
    ];
    const [first, second] = snapshots(catalog) as [Snapshot, Snapshot];
    const rows = { "weft.jobs": touched({ statements: ["UPDATE"] }), "weft.new": touched({}) };
    const { breaks, reviews } = planReturn([first, { ...second, details, rows }]);
    expect(breaks).toEqual([]);
    expect(reviews.map(({ object }) => object).sort()).toEqual([
      "column weft.jobs.must",
      "constraint weft.jobs.short",
      "function weft.ping()",
      "rows weft.jobs",
      "trigger weft.jobs.late",
    ]);
    expect(reviews.every(({ migration }) => migration === "0002_b")).toBe(true);
    expect(reviews.find(({ object }) => object.startsWith("constraint"))).toMatchObject({
      problem: expect.stringContaining("CHECK (x)"),
      table,
    });
  });

  it("says what a changed definition was", () => {
    const column = (checksum: string, definition: string) => ({
      catalog: [...base, entry("column", "weft.jobs.state", checksum)],
      details: [
        { kind: "column", name: "weft.jobs.state", table: "weft.jobs", definition, harmless: true },
      ],
    });
    const [first, second] = snapshots(base) as [Snapshot, Snapshot];
    const { breaks } = planReturn([
      { ...first, ...column("1", "text, default 'a'") },
      { ...second, ...column("2", "text, default 'b'") },
    ]);
    expect(breaks).toMatchObject([
      { problem: "changes from text, default 'a' to text, default 'b'" },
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

describe("the rows that a migration touches", () => {
  const ask = (...steps: Partial<Touched>[]) => {
    const [first] = snapshots(base) as [Snapshot, Snapshot];
    const list = steps.map((some, index) => ({
      ...first,
      migration: `000${index + 2}_x`,
      catalog: [...base, entry("relation", "weft_meta.actions")],
      rows: { "weft.jobs": touched(some) },
    }));
    return planReturn([first, ...list]).reviews.map(({ migration, object, problem }) =>
      [migration, object, problem].join(" "),
    );
  };

  it.each([
    [
      { statements: ["INSERT", "TRUNCATE"], anew: true, moved: 5, rows: 5 },
      "(INSERT, TRUNCATE). Of the 5 in the rehearsal, none are gone or changed",
    ],
    [
      { statements: ["TRUNCATE"], anew: true, moved: 5, rows: 5, lost: 5, more: -5 },
      "(TRUNCATE). Of the 5 in the rehearsal, 5 are gone or changed",
    ],
    [
      { anew: true, moved: 2, rows: 2, lost: 1 },
      "(the whole table again). Of the 2 in the rehearsal, 1 is gone or changed",
    ],
    [{ moved: 1, rows: 2, lost: 1 }, "(with triggers off). Of the 2 in the rehearsal, 1 is"],
    [{ statements: ["UPDATE"] }, "(UPDATE). The rehearsal had none"],
    [{ statements: ["INSERT"], more: 1 }, "(INSERT). The rehearsal had none, 1 more is there now"],
  ])("need a person, whatever is left of them: %j", (some, problem) => {
    expect(ask(some)).toEqual([
      expect.stringContaining(`0002_x rows weft.jobs are written by the migration ${problem}`),
    ]);
  });

  it("are told for every migration", () => {
    const [only, ...more] = ask({ statements: ["TRUNCATE"] }, { statements: ["UPDATE"] });
    expect(more).toEqual([]);
    expect(only).toMatch(/^0003_x .*UPDATE.*Before that, by 0002_x, they .*TRUNCATE/);
  });

  it("may grow in the lists that every release brings, and nowhere else", () => {
    const list = [...base, entry("relation", "weft_meta.actions")];
    const at = (some: Partial<Touched>) => {
      const [first, second] = snapshots(list) as [Snapshot, Snapshot];
      const rows = { "weft_meta.actions": touched(some) };
      return planReturn([
        { ...first, catalog: list },
        { ...second, rows },
      ]);
    };
    expect(at({ statements: ["INSERT"], rows: 4, more: 2 })).toMatchObject({
      reviews: [],
      notes: ["0002_b adds 2 to the list weft_meta.actions."],
    });
    expect(at({ statements: ["INSERT", "UPDATE"], rows: 4, more: 2 }).reviews).toHaveLength(1);
    expect(at({ statements: ["INSERT"], rows: 4, lost: 1 }).reviews).toHaveLength(1);
  });

  it("are compared by value, place and file", () => {
    const table = (file: string, rows: [string, string][]) => ({
      file,
      columns: [],
      rows: new Map(rows),
    });
    const two = table("1", [
      ["a", "x"],
      ["b", "x"],
    ]);
    expect(compare(two, two, [])).toEqual(touched({ rows: 2 }));
    // As many as before, and one of two equal rows is another one now.
    const again = table("2", [
      ["c", "x"],
      ["d", "y"],
    ]);
    expect(compare(two, again, [])).toEqual(touched({ anew: true, moved: 2, rows: 2, lost: 1 }));
    expect(compare(two, undefined, [])).toMatchObject({ anew: true, lost: 2, more: -2 });
  });
});

describe("what the approval does not compare", () => {
  type Part = NonNullable<Snapshot["hidden"]>[number];
  const part = (kind: string, name: string, some: Partial<Part> = {}): Part => ({
    ...{ kind, name, table: null, quiet: true, definition: "1", last: null },
    ...some,
  });
  const ask = (...lists: Part[][]) => {
    const [first] = snapshots(base) as [Snapshot, Snapshot];
    return planReturn(
      lists.map((hidden, index) => ({ ...first, migration: `000${index + 1}_x`, hidden })),
    ).reviews.map(({ migration, object, problem }) => `${migration} ${object} ${problem}`);
  };

  it("needs a person when it changes or goes away", () => {
    const mood = part("type", "weft.mood");
    expect(ask([mood], [{ ...mood, definition: "2" }])).toEqual([
      expect.stringContaining("0002_x type weft.mood changes"),
    ]);
    expect(ask([mood], [])).toEqual(["0002_x type weft.mood is removed"]);
    expect(ask([mood], [{ ...mood, definition: "2" }], [mood])).toEqual([]);
  });

  it("is no news when it is new, unless it can take the place of something", () => {
    expect(ask([], [part("type", "weft.mood"), part("sequence", "weft.new_seq")])).toEqual([]);
    expect(ask([], [part("cast", "text to uuid", { quiet: false })])).toHaveLength(1);
    // The partition of a table that is new as a whole.
    const child = { quiet: false, table: "weft.new" };
    expect(ask([], [part("inheritance", "weft.new from weft.part", child)])).toEqual([]);
  });

  it("finds a sequence that goes back, and lets it go on", () => {
    const at = (last: string | null) => [part("sequence", "weft.jobs_seq", { last })];
    expect(ask(at("5"), at("9"))).toEqual([]);
    expect(ask(at("5"), at("2"))).toEqual([expect.stringContaining("goes back")]);
    // Numbers that a later migration gives again.
    expect(ask(at("5"), at("2"), at("9"))).toEqual([
      expect.stringContaining("0002_x sequence weft.jobs_seq goes back"),
    ]);
    expect(ask(at("90071992547409931"), at("90071992547409930"))).toHaveLength(1);
    expect(ask(at("5"), at(null))).toEqual([expect.stringContaining("goes back")]);
  });
});

describe("the columns of an ordinary index", () => {
  const column = (name: string, some: Partial<Column> = {}): [string, Column] => [
    name,
    { name, type: "text", length: -1, checks: [], references: [], ...some },
  ];
  const size = (...checks: string[]) => bytesOf("a.t.x", new Map([column("a.t.x", { checks })]));

  // As pg_get_expr() writes them.
  it.each([
    ["(char_length(x) <= 40)", 160],
    ["((char_length(x) >= 1) AND (char_length(x) <= 40))", 160],
    ["(octet_length(x) = 32)", 32],
    ["((x IS NULL) OR ((btrim(x) <> ''::text) AND (length(x) <= 5)))", 20],
    ["(x = ANY (ARRAY['person'::text, 'company'::text]))", 7],
    ["(x = 'it''s'::text)", 4],
    ["(((x = 'a'::text) AND (y > 0)) OR (x = 'bcd'::text))", 3],
    ["(x ~ '^[a-z][a-z0-9_.-]{0,63}$'::text)", 256],
    ["((x COLLATE \"C\") ~ '^[a-z]{2}$'::text)", 8],
    ["((x ~ '^[a-z]*$'::text) AND (length(x) <= 60))", 240],
  ])("have a limit from %s", (check, bytes) => {
    expect(size(check)).toBe(bytes);
  });

  it.each([
    "(btrim(x) <> ''::text)",
    "(length(btrim(x)) <= 80)",
    "((length(x) <= 5) OR (y > 0))",
    "((length(x) <= 5) OR (y IS NULL))",
    "(NOT (length(x) <= 5))",
    "((length(x) <= 5) IS NOT FALSE)",
    "(length(y) <= 5)",
    "((length(x) - length(y)) <= 5)",
    "(length(x) <= y)",
    "(x ~ '^[a-z]+$'::text)",
    "(x ~ '^a|b$'::text)",
    "(x ~ '[a-z]{2}'::text)",
    "(x ~ '^[a-z]{2,}$'::text)",
    "(x ~~ 'abc'::text)",
    "(x <> ' AND (length(x) <= 5) AND '::text)",
    "CASE WHEN y THEN (length(x) <= 5) ELSE true END",
    "(x = ANY (ARRAY['a'::text, y]))",
  ])("have none from %s", (check) => {
    expect(size(check)).toBe(Number.POSITIVE_INFINITY);
  });

  it("have a limit from their type or from the column they refer to", () => {
    const columns = new Map([
      column("a.t.id", { type: "uuid", length: 16 }),
      column("a.t.code", { type: "character varying(10)" }),
      column("a.t.source", { references: ["a.s.source"] }),
      column("a.s.source", { checks: ["(length(source) <= 60)"] }),
      column("a.t.loop", { references: ["a.t.loop"] }),
      column("a.t.long", { checks: ["(length(long) <= 660)"] }),
      column("a.t.data", { type: "jsonb", checks: ["(length(data) <= 5)"] }),
    ]);
    expect(bytesOf("a.t.code", columns)).toBe(40);
    expect(bytesOf("a.t.source", columns)).toBe(240);
    for (const name of ["a.t.loop", "a.t.data", "a.t.unknown"])
      expect(fits([name], columns)).toBe(false);
    expect(fits(["a.t.id", "a.t.source"], columns)).toBe(true);
    // Each fits alone. Together they do not.
    expect(fits(["a.t.long"], columns)).toBe(true);
    expect(fits(["a.t.long", "a.t.id", "a.t.source"], columns)).toBe(false);
    expect(fits(["a.t.long", "a.t.long"], columns)).toBe(false);
  });
});

const ping = { migration: "0002_b", object: "function weft.ping()" };
const read = (...list: unknown[]) => readDeclarations(JSON.stringify(list), ["0001_a", "0002_b"]);

describe("a declared step", () => {
  const broken = { breaks: [{ ...ping, problem: "is removed" }], reviews: [] };
  const ask = (plan: Parameters<typeof judge>[0], ...list: unknown[]) =>
    judge(plan, read(...list), ["0002_b"], CHECKS);

  it("blocks without a declaration, and says which migration and which function", () => {
    const { result, lines } = ask(broken);
    expect(result).toBe("blocked");
    expect(lines[0]).toBe("0002_b breaks the return: function weft.ping() is removed.");
  });

  it("passes when it names every break, and says how to go back", () => {
    const { result, lines } = ask(broken, closed("0002_b"));
    expect(result).toBe("declared");
    expect(lines[0]).toContain("Go back by restore");
    expect(lines[1]).toContain("function weft.ping()");
  });

  it("blocks when a break is missing from it, or is not there any more", () => {
    const more = {
      ...broken,
      breaks: [...broken.breaks, { ...ping, object: "relation weft.jobs", problem: "changes" }],
    };
    expect(ask(more, closed("0002_b")).result).toBe("blocked");
    expect(ask(broken, { ...closed("0002_b"), breaks: ["*"] }).result).toBe("blocked");
    expect(ask({ breaks: [], reviews: [] }, closed("0002_b"))).toMatchObject({
      result: "unreviewed",
      lines: [expect.stringContaining("does not find it")],
    });
  });

  it("is not excused by a review", () => {
    const review = { object: ping.object, reason: "Somebody looked at it for a while." };
    expect(ask(broken, { migration: "0002_b", way: "direct", reviewed: [review] }).result).toBe(
      "blocked",
    );
  });

  it("says nothing about other steps", () => {
    const { result } = judge(
      { breaks: [], reviews: [] },
      read(closed("0002_b")),
      ["0003_c"],
      CHECKS,
    );
    expect(result).toBe("return");
  });
});

describe("a review", () => {
  const plan = { breaks: [], reviews: [{ ...ping, problem: "has a new body" }] };
  const direct = (reviewed: unknown) => ({
    migration: "0002_b",
    way: "direct",
    reviewed: [reviewed],
  });
  const ask = (...list: unknown[]) => judge(plan, read(...list), ["0002_b"], CHECKS);

  it("stays open until somebody names checks or explains it", () => {
    expect(ask()).toMatchObject({
      result: "unreviewed",
      lines: [
        "0002_b needs a person to check it: function weft.ping() has a new body.",
        expect.stringContaining("return-exceptions.json"),
      ],
    });
    expect(ask(direct({ object: ping.object, reason: "It only gained a comment." }))).toMatchObject(
      {
        result: "return",
        lines: [expect.stringContaining("It only gained a comment.")],
        covered: [],
      },
    );
    // The rehearsal still has to prove that these used it.
    expect(ask(direct({ object: ping.object, checks: ["contact"] }))).toMatchObject({
      result: "return",
      covered: [{ object: ping.object, checks: ["contact"] }],
    });
  });

  it("wants a reason where nothing counts the use", () => {
    const object = "type weft.mood";
    const mood = { breaks: [], reviews: [{ migration: "0002_b", object, problem: "changes" }] };
    const say = (some: object) =>
      judge(mood, read(direct({ object, ...some })), ["0002_b"], CHECKS);
    expect(say({ checks: ["contact"] })).toMatchObject({
      result: "unreviewed",
      lines: [expect.stringContaining("Give a reason")],
    });
    const reason = "The new value comes last and nobody writes it yet.";
    expect(say({ checks: ["contact"], reason })).toMatchObject({ result: "return", covered: [] });
  });

  it("does not take a check or an object that is not there", () => {
    expect(ask(direct({ object: ping.object, checks: ["everything"] }))).toMatchObject({
      result: "unreviewed",
      lines: [expect.stringContaining('"everything", which is not a check')],
    });
    expect(ask(direct({ object: "function weft.pong()", checks: ["contact"] })).lines).toContain(
      "0002_b declares function weft.pong(), but the check does not find it.",
    );
  });
});

describe("the declarations", () => {
  const review = { migration: "0002_b", way: "direct" };
  it.each([
    [{ ...closed("0002_b"), way: "hope" }],
    [{ ...closed("0002_b"), breaks: [] }],
    [{ ...closed("0002_b"), reason: "Because" }],
    [{ ...closed("0009_z") }],
    [{ ...review, reviewed: [] }],
    [{ ...review, reviewed: [{ object: "function weft.ping()" }] }],
    [{ ...review, reviewed: [{ object: "function weft.ping()", checks: [] }] }],
    [{ ...review, reviewed: [{ object: "function weft.ping()", reason: "Fine" }] }],
    [{ ...review, reviewed: [{ object: "a", checks: ["contact"], note: "x" }] }],
  ])("are refused when one is not complete", (wrong) => {
    expect(() => read(wrong)).toThrow();
  });

  it("are one for each migration", () => {
    expect(() => read(closed("0002_b"), closed("0002_b"))).toThrow("Two return declarations");
  });

  it("are valid in this repository", () => {
    const text = readFileSync(new URL("../return-exceptions.json", import.meta.url), "utf8");
    const names = MIGRATIONS.map(({ name }) => name);
    expect(() => readDeclarations(text, names)).not.toThrow();
  });
});

describe("the results of a visit", () => {
  const all = (wanted: string[]): Result[] =>
    wanted.map((name) => {
      const [check = "", visit] = name.split(", ");
      return { check, ...(visit && { visit }), seconds: 0 };
    });
  const wanted = expected(["first"], "second");

  it("have to be all there", () => {
    expect(problemsOf(settle(all(wanted), wanted))).toEqual([]);
    expect(settle([], wanted).missing).toEqual(wanted);
    expect(problemsOf(settle([], wanted))).toHaveLength(1);
    const [gone, ...rest] = wanted;
    expect(settle(all(rest), wanted).missing).toEqual([gone]);
    expect(settle(all([...wanted, "surprise"]), wanted).unexpected).toEqual(["surprise"]);
  });

  it("ask for what each visit reads, changes and writes", () => {
    expect(expected([], "first")).toContain("new company contact, first");
    expect(wanted).toContain("changed order, first");
    // Once as the other program left it, once after the changes.
    expect(wanted.filter((name) => name === "order revisions, first")).toHaveLength(2);
  });
});

describe("the reason of a failure", () => {
  const changed = {
    "function weft.ping()": "0002_b",
    "constraint weft.jobs.short": "0003_c",
    "column weft.jobs.note": "0003_c",
  };
  const log = (database: string, ...lines: string[]) =>
    lines.map((line) => `[${database}] ${line}`).join("\n");

  it("is a cause only when the database stopped at a changed object", () => {
    const { causes } = trace(
      log(
        "weft",
        'ERROR:  new row for relation "jobs" violates check constraint "short"',
        "CONTEXT:  PL/pgSQL function weft.ping() line 3 at SQL statement",
      ),
      "weft",
      changed,
    );
    expect(causes).toEqual([
      expect.stringContaining("0002_b breaks the return"),
      expect.stringContaining("constraint weft.jobs.short"),
    ]);
  });

  it("is only a clue otherwise", () => {
    for (const text of [
      log("other", 'ERROR:  violates check constraint "short"'),
      log("weft", "ERROR:  something else", "STATEMENT:  select weft.ping()"),
      "",
    ])
      expect(trace(text, "weft", changed)).toEqual({
        causes: [],
        clues: ["0002_b function weft.ping()", "0003_c constraint weft.jobs.short"],
      });
  });
});
