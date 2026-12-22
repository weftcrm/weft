// SPDX-License-Identifier: AGPL-3.0-only
// @weft/core/testing: a throwaway database for each database test file, and a
// local SMTP stub (smtp-stub.ts) for the tests of mail.
//
// DATABASE_URL names an admin connection (CI uses the postgres superuser of a
// throwaway server). createTestDatabase() provisions the Weft roles, creates
// a fresh database owned by weft_migrator, and by default applies the shipped
// migrations as weft_migrator. Tests then connect as the real roles: the URL of
// each role is DATABASE_URL with that user, no password and the new database, so
// the server must trust local connections for those roles, as the CI server does.
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import pg from "pg";
import { migrate } from "./migrate.ts";
import { loadShippedMigrations } from "./migration-files.ts";
import { MIGRATOR_ROLE, provisionDatabase, provisionRoles, type WeftRole } from "./roles.ts";

export { fixtureCredential } from "./assistant-demo.ts";
export {
  mailText,
  type ReceivedMail,
  type SmtpStub,
  type StubFault,
  startSmtpStub,
} from "./smtp-stub.ts";

export interface TestDatabase {
  /** Name of the database, for example "weft_test_3f9a1c0b2d4e". */
  name: string;
  /** Admin connection to this database (for checks no Weft role may run). */
  adminUrl: string;
  /** Connection to this database as one of the Weft roles. */
  urlFor(role: WeftRole): string;
  /** Opens a connected client as `role` (or as the admin); `drop()` closes it. */
  connect(role: WeftRole | "admin"): Promise<pg.Client>;
  /** Opens a test pool whose connections drop() waits to close. */
  pool(role: WeftRole, max?: number): pg.Pool;
  /** Closes every test pool and client, then drops the database. */
  drop(): Promise<void>;
}

function adminUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for the database tests");
  return url;
}

function withDatabase(url: string, database: string, user?: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  if (user !== undefined) {
    parsed.username = user;
    parsed.password = "";
  }
  return parsed.toString();
}

export async function createTestDatabase(
  options: { migrate?: boolean } = {},
): Promise<TestDatabase> {
  const admin = new pg.Client({ connectionString: adminUrl() });
  const name = `weft_test_${randomBytes(6).toString("hex")}`;
  await admin.connect();
  try {
    await provisionRoles(admin);
    await provisionDatabase(admin, name);
  } finally {
    await admin.end();
  }

  const clients: pg.Client[] = [];
  const pools: { pool: pg.Pool; connections: Set<Promise<void>> }[] = [];
  const database: TestDatabase = {
    name,
    adminUrl: withDatabase(adminUrl(), name),
    urlFor: (role) => withDatabase(adminUrl(), name, role),
    async connect(role) {
      const client = new pg.Client({
        connectionString: role === "admin" ? database.adminUrl : database.urlFor(role),
      });
      // A test may end this connection from the server (a terminated backend,
      // a dropped database): its next query fails with the error, and the
      // event is not thrown as an uncaught exception that fails the run.
      client.on("error", () => undefined);
      await client.connect();
      clients.push(client);
      return client;
    },
    pool(role, max) {
      const pool = new pg.Pool({ connectionString: database.urlFor(role), max });
      const connections = new Set<Promise<void>>();
      pool.on("connect", (client) => {
        const closed = new Promise<void>((resolve) => client.once("end", resolve));
        connections.add(closed);
        void closed.then(() => connections.delete(closed));
      });
      pools.push({ pool, connections });
      return pool;
    },
    async drop() {
      await Promise.all(
        pools.splice(0).map(async ({ pool, connections }) => {
          await pool.end();
          // pg resolves Pool.end() after removing clients from the pool. Their
          // sockets can still be closing. Wait before FORCE can terminate them.
          await Promise.all(connections);
        }),
      );
      await Promise.all(clients.splice(0).map((client) => client.end().catch(() => undefined)));
      const dropper = new pg.Client({ connectionString: adminUrl() });
      await dropper.connect();
      try {
        await dropper.query(
          `drop database if exists ${dropper.escapeIdentifier(name)} with (force)`,
        );
      } finally {
        await dropper.end();
      }
    },
  };

  if (options.migrate !== false) {
    try {
      const migrator = await database.connect(MIGRATOR_ROLE);
      await migrate(migrator, await loadShippedMigrations());
    } catch (error) {
      await database.drop();
      throw error;
    }
  }
  return database;
}

/**
 * Opens a full session for person `userId`, as the admin: the person counts as
 * enrolled in the second factor (with a stand-in secret, never a real one), and
 * the session passed it when it opened, under the person's credential version.
 * Returns the session's token, which the business role proves (S10). Only for
 * tests that are not about signing in; those sign in for real.
 */
export async function openFullSession(database: TestDatabase, userId: string): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  const admin = new pg.Client({ connectionString: database.adminUrl });
  await admin.connect();
  try {
    await admin.query("begin");
    await admin.query(
      `insert into weft_auth.two_factors (user_id, secret) values ($1, $2)
       on conflict (user_id) do nothing`,
      [userId, Buffer.alloc(48)],
    );
    await admin.query("update weft_auth.users set two_factor_enabled = true where id = $1", [
      userId,
    ]);
    const opened = await admin.query(
      `insert into weft_auth.sessions (user_id, token, expires_at, second_factor_at, credential_version)
       select u.id, $2, now() + interval '1 hour', now(), u.credential_version
         from weft_auth.users u where u.id = $1`,
      [userId, token],
    );
    if (opened.rowCount !== 1) throw new Error("no such person");
    await admin.query("commit");
  } catch (error) {
    await admin.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await admin.end();
  }
  return token;
}

/**
 * Opens a session for person `userId` that has not passed the second factor,
 * as the admin, under the person's credential version: what a password alone
 * opens (or, with `firstFactor` "provider", what a sign-in provider would open,
 * S11). Whether it is a full or a restricted session is for the database to
 * say (weft.session_standing()). Returns the session's token.
 */
export async function openPasswordSession(
  database: TestDatabase,
  userId: string,
  firstFactor: "password" | "provider" = "password",
): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  const admin = new pg.Client({ connectionString: database.adminUrl });
  await admin.connect();
  try {
    const opened = await admin.query(
      `insert into weft_auth.sessions (user_id, token, expires_at, credential_version, first_factor)
       select u.id, $2, now() + interval '1 hour', u.credential_version, $3
         from weft_auth.users u where u.id = $1`,
      [userId, token, firstFactor],
    );
    if (opened.rowCount !== 1) throw new Error("no such person");
  } finally {
    await admin.end();
  }
  return token;
}

/** Fixture actors whose browser token is used in direct database assertions. */
export type WebActor = import("./actions.ts").PersonActor & {
  credential: { kind: "web"; session: string };
};

/** Generates a synthetic bcrypt hash for S64 credential import tests (low cost by default). */
export function hashBcryptForTest(password: string, cost = 4): Promise<string> {
  return bcrypt.hash(password, cost);
}

export function sampleSalesRevision(
  authorId: string,
  subjects: string[],
): import("./import/sales.ts").SalesRevision {
  return {
    kind: "order",
    year: 2019,
    sequence: 31,
    authorId,
    createdAt: "2019-10-10T10:00:00Z",
    subjects,
    purpose: "operational",
    document: {
      company: { name: "Workshop", details: "" },
      contact: "Sample",
      terms: "",
      number: "ORD-2019/0031",
      date: "2019-10-10",
      title: "Shelf",
      revision: 1,
      lines: [
        {
          id: "shelf",
          text: "Shelf",
          quantity: 1,
          extensions: [
            {
              schema: "bottega.shelf@1",
              reference: "panel-1",
              side: "A",
              text: "Oak",
              data: { finish: "oak" },
            },
          ],
          money: {
            unitMinor: "1001",
            vatIncluded: false,
            rateBps: 1000,
            discountBps: 0,
            netMinor: "1001",
            grossMinor: "1102",
          },
        },
      ],
      money: {
        currency: "EUR",
        regime: "sample",
        version: "1",
        rule: "none",
        discountBps: 0,
        legalNotes: [],
        rates: [{ rateBps: 1000, netMinor: "1001", vatMinor: "101" }],
        netMinor: "1001",
        vatMinor: "101",
        grossMinor: "1102",
        payableMinor: "1102",
      },
    },
  };
}
export { sendOnce as simulateConnectorEffect } from "./connectors/effects.ts";

/** Neutral sample for exercising the same installed card in PostgreSQL and Chromium. */
export function sampleConsentCard() {
  const self = {
    question: "Possiamo usare le tue preferenze per consigliarti i corsi?",
    explanation:
      "Usiamo gli argomenti che scegli e i tuoi orari per suggerirti corsi adatti a te. Puoi cambiare idea quando vuoi.",
    decline: "Se scegli No, puoi comunque consultare tutti i corsi.",
    detail:
      "La scuola usa le preferenze solo per i suggerimenti. Puoi rivedere la scelta e revocare il consenso in qualsiasi momento.",
    yes: "Hai scelto Sì. Useremo le tue preferenze per i suggerimenti.",
    no: "Hai scelto No. Puoi consultare tutti i corsi.",
  };
  const parent = {
    ...self,
    question: "Possiamo usare le preferenze di tuo figlio?",
    explanation:
      "Scegliendo Sì dichiari di essere il genitore e di avere il consenso dell’altro genitore.",
  };
  function lines(width: number, height: number) {
    return Array.from({ length: 17 }, (_, i) => {
      const t = i / 16;
      const d = Array.from({ length: 121 }, (_, k) => {
        const x = k / 120;
        const arc = (center: number, spread: number, depth: number) =>
          depth * Math.exp(-0.5 * ((x - center) / spread) ** 2);
        const wave =
          arc(0.2, 0.035, 0.35) +
          arc(0.33, 0.06, 0.86) +
          arc(0.53, 0.075, 1) +
          arc(0.72, 0.07, 0.42) +
          arc(0.87, 0.05, 0.24);
        const y = height * (0.3 + 0.62 * t + 0.34 * (1 - t) ** 1.7 * wave);
        return (k ? "L" : "M") + (x * width).toFixed(1) + " " + y.toFixed(1);
      }).join("");
      return {
        d,
        tone: i ? "accent" : "highlight",
        opacity: i ? Number((0.95 - 0.72 * t).toFixed(2)) : 1,
        width: i ? 1.6 : 2.6,
      };
    });
  }
  const guardian = { ...parent, explanation: "Scegliendo Sì dichiari di essere il tutore." };
  return {
    format: 2,
    id: "com.example.courses",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <2.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    ui: [],
    actions: [],
    jobs: [],
    data: {
      adds: { companyRecordTypes: ["courses.proof", "courses.state"] },
      grants: [],
      export: false,
      search: [],
      companySchemas: {
        "courses.proof": { immutable: true },
        "courses.state": {
          publicFields: { use: "text", ref: "text", withdrawn: "boolean", when: "timestamp" },
        },
      },
      consentEvidence: {
        proof: "courses.proof",
        state: "courses.state",
        purposes: ["suggestions"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn", revokedAt: "when" },
      },
      consentRequests: {
        suggestions: {
          version: "1",
          self,
          parent,
          guardian,
          soleParent: {
            ...parent,
            explanation: "Scegliendo Sì dichiari di essere l’unico genitore che decide.",
          },
          renew: { ...self, explanation: "Ora decidi tu. " + self.explanation },
          declared: { ...self, explanation: "Abbiamo già le tue preferenze. " + self.explanation },
          internalDeclaration: true,
          illustration: { wide: lines(1000, 293), narrow: lines(700, 350) },
        },
      },
    },
  };
}
