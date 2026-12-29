// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { RpcRequest, RpcResponse } from "@weft/plugin-sdk";
import {
  answerConsent,
  BUSINESS_ROLE,
  createOwner,
  createPerson,
  createSite,
  encodePrivateTrustConfig,
  issueConsent,
  issueInstallCode,
  JOBS_ROLE,
  parsePrivateTrustConfig,
  RUNTIME_ROLE,
  readRoles,
  setPersonRoles,
  setPersonSites,
  withCompany,
} from "../../src/index.ts";
import { RunnerError } from "../../src/plugin-runner/errors.ts";
import type * as supervisor from "../../src/plugin-runner/supervisor.ts";
import { openFullSession, type TestDatabase, type WebActor } from "../../src/testing.ts";

export const publisher = generateKeyPairSync("ed25519");
export const reviewer = generateKeyPairSync("ed25519");
export const trust = parsePrivateTrustConfig(
  encodePrivateTrustConfig({
    reviewerActive: reviewer.publicKey,
    publishers: { bottega: [publisher.publicKey] },
  }),
);
export const FONTS = join(import.meta.dirname, "../../../../apps/web/app/fonts");

export async function interactiveTeam(
  db: TestDatabase,
  company: string,
  defaultPlugin: string,
  defaultPurpose: string,
) {
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web", session: await openFullSession(db, id) },
  });

  const business = db.pool(BUSINESS_ROLE);
  const jobs = db.pool(JOBS_ROLE);
  const admin = await db.connect("admin");
  const runtime = db.pool(RUNTIME_ROLE);
  const hash = async () => "hash-of-the-fixture-password";
  await withCompany(runtime, company, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega')", [company]),
  );
  const code = await issueInstallCode(runtime, company);
  const owner = await actor(
    await createOwner(runtime, company, { code, name: "Marco", email: "marco@example.test" }, hash),
  );
  const person = await createPerson(
    business,
    company,
    owner,
    { name: "Giulia", email: "giulia@example.test" },
    hash,
  );
  const role = (await readRoles(business, company, owner)).find((r) => r.readyKey === "sales");
  if (!role) throw new Error("Missing ready Sales role");
  await setPersonRoles(business, company, owner, person, [role.id]);
  const site = await createSite(business, company, owner, "Bottega");
  await setPersonSites(business, company, owner, person, [site]);
  await setPersonSites(business, company, owner, owner.id, [site]);
  const seller = await actor(person);
  /** Only the person in charge of the contact may ask, as for every protected answer. */
  async function consent(
    subject: string,
    choice: "yes" | "no",
    review = choice === "no",
    pluginId = defaultPlugin,
    purpose = defaultPurpose,
  ) {
    const installation = (
      await admin.query("select id from weft.plugins where plugin_id=$1", [pluginId])
    ).rows[0].id;
    const issued = await issueConsent(business, company, seller, {
      subject,
      plugin: installation,
      purpose,
      channel: "link",
      role: "self",
      review,
    });
    if (!issued || !("token" in issued)) throw new Error("No consent link");
    const answered = await answerConsent(business, company, issued.token, { choice });
    if (!answered) throw new Error("No consent answer");
  }

  return { business, jobs, admin, owner, site, seller, actor, consent };
}

export type Rpc = (
  method: RpcRequest["method"],
  params: Record<string, unknown>,
) => Promise<RpcResponse>;

export type Program = (
  input: { values: Record<string, unknown> },
  rpc: Rpc,
  signal: AbortSignal,
) => Promise<unknown>;

/** The host side of a real supervisor, with a function in the place of the container. */
export function fakeSupervisor(
  stage: { plugin: Program; unstarted?: string | undefined; after?: () => Promise<void> },
  started?: (input: unknown) => void,
): Awaited<ReturnType<typeof supervisor.startTargetSupervisor>> {
  return {
    async run(work: supervisor.SupervisedWork) {
      const signal = AbortSignal.any([
        AbortSignal.timeout(8_000),
        ...(work.signal ? [work.signal] : []),
      ]);
      if (!(await work.current(signal))) return "context_denied";
      if (stage.unstarted) return stage.unstarted;
      try {
        let input: unknown;
        await work.start((value) => {
          input = value;
        }, signal);
        started?.(input);
        let calls = 0;
        const result = await stage.plugin(
          input as { values: Record<string, unknown> },
          (method, params) =>
            work.call(
              { id: String(++calls), method, token: work.token, params } as RpcRequest,
              signal,
            ),
          signal,
        );
        work.result?.(result);
      } catch (error) {
        if (signal.aborted) return "stopped";
        if (error instanceof RunnerError) return error.code;
        throw error;
      }
      return "complete";
    },
    async close() {
      await stage.after?.();
    },
  };
}

// The sample program in a process of its own, over the same lines as in the container.
export function workshopProgram(path: string) {
  return async (input: unknown, rpc: Rpc) => {
    const child = spawn(process.execPath, [path], {
      env: {},
      stdio: ["pipe", "pipe", "inherit"],
    });
    try {
      const token = "sample";
      child.stdin.write(`${JSON.stringify({ type: "start", token, input, result: true })}\n`);
      for await (const line of createInterface({ input: child.stdout })) {
        const message = JSON.parse(line);
        if (message.type === "done") return message.result;
        const reply = await rpc(message.method, message.params);
        child.stdin.write(`${JSON.stringify({ ...reply, id: message.id })}\n`);
      }
      throw new Error("The sample gave no result");
    } finally {
      child.kill("SIGKILL");
    }
  };
}
