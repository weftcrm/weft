// SPDX-License-Identifier: AGPL-3.0-only
// The long proof of the rehearsal: whole changes that ruin the return, each a commit on top of the
// candidate with its own image, as the next pull request would bring them. CI does not run it. Run
// it after a change to the rehearsal, on both versions of PostgreSQL. See wiki/testing.md.
//
//   node packages/core/test/return/mutations.ts [COMMIT] --postgres=IMAGE [--only=NAME,...]
//
// It writes commits that no branch names, so git forgets them later, and touches no file of the
// checkout. The images and tags it makes go away at the end.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { DECLARATIONS, gitHistory } from "./pair.ts";
import type { Declaration } from "./plan.ts";

const HERE = import.meta.dirname;
const {
  values: { postgres = "", only },
  positionals: [commit = "HEAD"],
} = parseArgs({
  allowPositionals: true,
  options: { postgres: { type: "string" }, only: { type: "string" } },
});
if (!postgres) throw new Error("--postgres=IMAGE is missing");

const git = (args: string[], options: { input?: string; env?: Record<string, string> } = {}) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
    env: { ...process.env, ...options.env },
  }).trim();
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  cwd: HERE,
  encoding: "utf8",
}).trim();
const base = git(["rev-parse", "--verify", `${commit}^{commit}`]);
const history = gitHistory(root);
const last = history.migrations(base).length;
const numbered = (name: string, offset = 1) => `${String(last + offset).padStart(4, "0")}_${name}`;
const newest = history.migrations(base).at(-1)?.name ?? "";
const broken = (name: string, folder = "breaks") =>
  readFileSync(join(HERE, `${folder}/${name}.sql`), "utf8");
const harmless = `-- SPDX-License-Identifier: AGPL-3.0-only
-- A column that the previous program does not name.
alter table weft.contacts add column rehearsal_note text;
`;

interface Change {
  migrations?: [name: string, sql: string][];
  /** The program follows its migration: this text becomes that one in these files. */
  program?: { from: string; to: string; files: string[] };
  declare?: (list: Declaration[]) => Declaration[];
}
/** A commit after `parent`, as a squashed pull request would be. */
function change(parent: string, { migrations = [], program, declare }: Change): string {
  const scratch = mkdtempSync(join(tmpdir(), "weft-return-"));
  const env = {
    GIT_INDEX_FILE: join(scratch, "index"),
    GIT_AUTHOR_NAME: "Return rehearsal",
    GIT_AUTHOR_EMAIL: "rehearsal@example.test",
    GIT_COMMITTER_NAME: "Return rehearsal",
    GIT_COMMITTER_EMAIL: "rehearsal@example.test",
  };
  const put = (path: string, text: string) => {
    const blob = git(["hash-object", "-w", "--stdin"], { input: text });
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], { env });
  };
  try {
    git(["read-tree", parent], { env });
    const manifest = "packages/core/src/manifest.ts";
    let entries = "";
    for (const [name, sql] of migrations) {
      put(`packages/core/migrations/${name}.sql`, sql);
      const checksum = createHash("sha256").update(sql).digest("hex");
      entries += `  {\n    version: ${Number(name.slice(0, 4))},\n    name: "${name}",\n    checksum: "${checksum}",\n  },\n`;
    }
    if (entries)
      put(
        manifest,
        `${git(["show", `${parent}:${manifest}`]).replace(/\]\);$/, () => `${entries}]);`)}\n`,
      );
    for (const path of program?.files ?? []) {
      const text = git(["show", `${parent}:${path}`]);
      if (!program || !text.includes(program.from))
        throw new Error(`${path} does not name ${program?.from}`);
      put(path, `${text.replaceAll(program.from, program.to)}\n`);
    }
    if (declare)
      put(
        DECLARATIONS,
        JSON.stringify(declare(JSON.parse(git(["show", `${parent}:${DECLARATIONS}`])))),
      );
    // Never the same tree as the parent, so never the same image.
    put("packages/core/test/return/mutation.txt", `${randomUUID()}\n`);
    const tree = git(["write-tree"], { env });
    return git(["commit-tree", tree, "-p", parent, "-m", "A change for the return rehearsal"], {
      env,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const made = new Set<string>();
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
function build(previous: string, candidate: string) {
  let missing = false;
  for (const one of [previous, candidate])
    if (spawnSync("docker", ["image", "inspect", `weft-return:${one}`]).status) {
      made.add(one);
      missing = true;
    }
  if (missing)
    execFileSync(join(HERE, "images.sh"), [previous, candidate], { cwd: root, stdio: "inherit" });
}
function run(candidate: string) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(HERE, "rehearse.ts"), candidate, `--postgres=${postgres}`, "--breaks=none"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return { status, said: `${stdout}${stderr}` };
}

interface Case {
  name: string;
  make: () => string;
  /** None when the run stops before it needs one. */
  images?: (candidate: string) => void;
  passes?: true;
  says: string[];
}
const built = (candidate: string) => build(history.parent(candidate) ?? "", candidate);
const direct = (name: string, object: string, checks: string[]): Declaration => ({
  migration: numbered(name),
  way: "direct",
  reviewed: [{ object, checks }],
});
/** Two migrations in one change: the first has no direct return, and says so. */
function declaredStep() {
  const name = numbered("removed_function");
  return change(base, {
    migrations: [
      [name, broken("removed_function")],
      [numbered("harmless", 2), harmless],
    ],
    program: {
      from: "weft.latest_ping()",
      to: "weft.newest_ping()",
      files: ["packages/core/src/grants.ts", "packages/core/src/jobs.ts"],
    },
    declare: (list) => [
      ...list,
      {
        migration: name,
        way: "bridge",
        breaks: ["function weft.latest_ping()"],
        reason: "The previous program calls a function that has another name now.",
      },
    ],
  });
}
const keys = "rows weft.duplicate_keys";
const order = "function weft.order_for(p_quote uuid, p_revision uuid)";
const cases: Case[] = [
  {
    name: "order_format",
    make: () => change(base, { migrations: [[numbered("order_format"), broken("order_format")]] }),
    images: built,
    says: [
      "THE RETURN IS BLOCKED",
      `${numbered("order_format")} needs a person to check it: ${order} has a new body.`,
      "doc.lines.map is not a function",
    ],
  },
  {
    name: "order_format declared as covered",
    make: () =>
      change(base, {
        migrations: [[numbered("order_format"), broken("order_format")]],
        declare: (list) => [...list, direct("order_format", order, ["order revisions"])],
      }),
    images: built,
    says: [
      "THE RETURN IS BLOCKED",
      `${numbered("order_format")} was reviewed: ${order}`,
      "order revisions, before the update: doc.lines.map is not a function",
    ],
  },
  {
    name: "refused_company",
    make: () =>
      change(base, { migrations: [[numbered("refused_company"), broken("refused_company")]] }),
    images: built,
    says: [
      "THE RETURN IS BLOCKED",
      `${numbered("refused_company")} needs a person to check it: constraint weft.contacts.only_people is new`,
    ],
  },
  {
    name: "emptied_keys",
    make: () => change(base, { migrations: [[numbered("emptied_keys"), broken("emptied_keys")]] }),
    images: built,
    says: [
      "THE RETURN IS BLOCKED",
      `${numbered("emptied_keys")} needs a person to check it: ${keys} are written by the migration (TRUNCATE).`,
      "possible duplicates, before the update: the contacts with the same name",
    ],
  },
  {
    name: "emptied_keys declared as covered",
    make: () =>
      change(base, {
        migrations: [[numbered("emptied_keys"), broken("emptied_keys")]],
        declare: (list) => [...list, direct("emptied_keys", keys, ["possible duplicates"])],
      }),
    images: built,
    says: [
      "THE RETURN IS BLOCKED",
      `${numbered("emptied_keys")} was reviewed: ${keys}`,
      "possible duplicates, before the update: the contacts with the same name",
    ],
  },
  {
    name: "ordinary additions undeclared",
    make: () =>
      change(base, { migrations: [[numbered("ordinary"), broken("ordinary", "compared")]] }),
    images: built,
    passes: true,
    says: [
      "The return works for what the rehearsal does",
      `${numbered("ordinary")} adds 1 to the list weft_meta.contact_sources.`,
    ],
  },
  {
    name: "three breaks at once",
    make: () =>
      change(base, {
        migrations: ["removed_column", "changed_result", "revoked_grant"].map((name, index) => [
          numbered(name, index + 1),
          broken(name),
        ]),
      }),
    images: built,
    says: [
      "THE RETURN IS BLOCKED",
      `${numbered("removed_column")} breaks the return: column weft.companies.delivery_days is removed.`,
      "breaks the return: function weft.delivery_days() changes result.",
      `${numbered("revoked_grant", 3)} breaks the return: grant weft_business function weft.delivery_days(): EXECUTE is taken away from the previous program.`,
    ],
  },
  {
    name: "a declaration for a migration already on main",
    make: () =>
      change(base, {
        declare: (list) => [
          ...list.filter(({ migration }) => migration !== newest),
          {
            migration: newest,
            way: "restore",
            breaks: ["*"],
            reason: "This is a bogus retrospective exception.",
          },
        ],
      }),
    says: [`The return declaration of ${newest} cannot be`, "that migration is already on main"],
  },
  {
    name: "another image under the name of the candidate",
    make: () => change(base, {}),
    images: (candidate) => {
      build(base, base);
      made.add(candidate);
      docker("tag", `weft-return:${base}`, `weft-return:${candidate}`);
    },
    says: ["THE RETURN IS BLOCKED", `is not the candidate program: it says it is ${base}`],
  },
  {
    name: "a declared step",
    make: declaredStep,
    images: built,
    passes: true,
    says: [
      "There is no direct return, as declared",
      `${numbered("removed_function")} has no direct return, as declared. Go back by bridge`,
    ],
  },
  {
    name: "the change after a declared step",
    make: () => change(declaredStep(), {}),
    images: built,
    passes: true,
    says: [
      `main declares that ${numbered("removed_function")} has no direct return`,
      "every check passed. Both programs have the same migrations",
    ],
  },
];

const names = only?.split(",");
const picked = cases.filter(({ name }) => !names || names.includes(name));
if (!picked.length)
  throw new Error(`--only names none of: ${cases.map(({ name }) => name).join(", ")}`);
let wrong = 0;
try {
  for (const { name, make, images, passes, says } of picked) {
    const start = performance.now();
    const candidate = make();
    images?.(candidate);
    const { status, said } = run(candidate);
    const missing = says.filter((part) => !said.includes(part));
    const right = (status === 0) === (passes === true) && !missing.length;
    if (!right) wrong++;
    console.log(
      `${right ? "as expected" : "WRONG"}  ${name}: ${passes ? "passes" : "blocked"}, ${((performance.now() - start) / 1000).toFixed(0)} s`,
    );
    if (!right)
      console.log(`Exit ${status}. Not said: ${JSON.stringify(missing)}\n${said.slice(-6000)}`);
  }
} finally {
  for (const one of made) spawnSync("docker", ["image", "rm", `weft-return:${one}`]);
}
console.log(`${picked.length - wrong} of ${picked.length} as expected`);
process.exitCode = wrong ? 1 : 0;
