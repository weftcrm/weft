// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac } from "node:crypto";
import { request as http } from "node:http";
import { request as https } from "node:https";
import type pg from "pg";
import { accountDirectory, newDirectory } from "../connectors/accounts.ts";
import { type VaultScope, vaultKeys } from "../connectors/vault.ts";
import { canReadContact } from "../contacts.ts";
import { withCompany } from "../context.ts";
import { personalPrograms, personalProviders, personalQuestionsEnabled } from "./programs.ts";
import {
  type AiQuestion,
  askQuestion,
  type QuestionAdapter,
  questionPrompt,
  settingsQuestionPrompt,
} from "./question.ts";
import { routeAi } from "./router.ts";

type Provider = (typeof personalProviders)[number];
type Operation = "status" | "connect" | "disconnect" | "probe";
type State =
  | "busy"
  | "pending"
  | "available"
  | "expired"
  | "connected"
  | "unavailable"
  | "verified"
  | "failed";
export interface PersonalResult {
  state: State;
  questions?: true;
  /** confirm: the program printed that the person only confirms the code. */
  challenge?: { address: string; device?: string; next?: string; confirm?: true };
}

/** The trusted installation service owns login and encrypted storage. It must
 * isolate each directory, enforce limits and delete it on disconnect. A probe
 * must atomically match the live generation, including after logout/relogin. */
interface Target {
  provider: Provider;
  directory: string;
  limits: typeof limits;
}
export type PersonalRequest = Target &
  (
    | {
        version: 1;
        company?: string;
        operation: Operation;
        generation?: string;
        prompt?: string;
      }
    | {
        version: 2;
        operation: "ask";
        person: string;
        generation: string;
        prompt: string;
        maxOutputBytes: number;
      }
  );
export interface PersonalExecutor {
  run: (
    request: PersonalRequest,
    signal: AbortSignal,
    login?: { attempt: string; code: string },
  ) => Promise<unknown>;
  loginOrigin: string;
}
export interface PersonalInstallation {
  official?: PersonalExecutor;
}

function service(endpoint?: string, secret?: string): PersonalExecutor | undefined {
  if (!endpoint || !secret) return;
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
  )
    return;
  return {
    loginOrigin: url.origin,
    async run(request, signal, login) {
      // The executor reports account state. Probes run only on tools-off programs.
      // Cleanup must remain possible even when a program is no longer admitted.
      if (request.operation === "probe" && !personalQuestionsEnabled(request.provider))
        return { state: "unavailable" };
      if (
        login &&
        (request.operation !== "connect" || !/^[A-Za-z0-9_-]{16,128}$/.test(login.attempt))
      )
        throw new Error("personal_attempt");
      const target = login ? new URL("/login/" + login.attempt, url) : url;
      const pem = Buffer.from(process.env.WEFT_AI_EXECUTOR_TLS ?? "", "base64").toString();
      const [ca, cert] =
        pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];
      if (pem && (!ca || !cert || url.protocol !== "https:")) throw new Error("personal_tls");
      const send = url.protocol === "https:" ? https : http;
      return new Promise<unknown>((resolve, reject) => {
        const req = send(
          target,
          {
            method: "POST",
            agent: false,
            signal,
            ...(pem && { ca, cert, key: pem }),
            headers: { "content-type": "application/json", authorization: "Bearer " + secret },
          },
          (response) => {
            response.on("error", reject);
            if (response.statusCode !== 200) {
              response.destroy();
              reject(new Error("personal_transport"));
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > (request.operation === "ask" ? 512 * 1024 : limits.outputBytes))
                response.destroy(new Error("personal_size"));
              else chunks.push(chunk);
            });
            response.on("end", () => {
              try {
                resolve(JSON.parse(Buffer.concat(chunks).toString()));
              } catch {
                reject(new Error("personal_response"));
              }
            });
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(login ? { ...request, code: login.code } : request));
      });
    },
  };
}

export function personalInstallation(): PersonalInstallation {
  const configured = (url?: string, key?: string) => {
    try {
      return service(url, key);
    } catch {
      return undefined;
    }
  };
  const official = configured(process.env.WEFT_AI_EXECUTOR_URL, process.env.WEFT_AI_EXECUTOR_KEY);
  return official ? { official } : {};
}

/** This settings check sends only a fixed challenge. No record lookup, tools,
 * user-supplied prompt, model output or provider errors cross this boundary. */
export async function personalAccount(
  scope: VaultScope,
  provider: Provider,
  operation: Operation,
  installation = personalInstallation(),
  login?: { attempt: string; code: string },
  /** Ends the executor call early, for example when the browser stops waiting. */
  abort?: AbortSignal,
): Promise<PersonalResult> {
  if (
    !personalProviders.includes(provider) ||
    !["status", "connect", "disconnect", "probe"].includes(operation)
  )
    return { state: "failed" };
  const executor = installation.official;
  if (!executor) return { state: "unavailable" };
  try {
    const directory = await accountDirectory(
      scope,
      provider,
      login || operation === "probe" || operation === "status" ? "read" : operation,
    );
    if (!directory && operation === "probe") return { state: "failed" };
    if (!directory && operation === "disconnect") return { state: "available" };
    if (!directory && operation === "connect") return { state: "failed" };
    if (
      login &&
      (operation !== "connect" ||
        !/^[A-Za-z0-9_-]{32}$/.test(login.attempt) ||
        !/^[!-~]{1,2048}$/.test(login.code))
    )
      return { state: "failed" };
    const deadline = AbortSignal.timeout(operation === "status" ? 6000 : limits.timeoutMs);
    const signal = abort ? AbortSignal.any([deadline, abort]) : deadline;
    const call = async (action: Operation, generation?: string) => {
      const reply = await executor.run(
        {
          version: 1,
          provider,
          directory:
            directory ??
            newDirectory(scope.companyId, scope.actor.id, provider, vaultKeys().directoryKey),
          operation: action,
          ...(action === "connect" && {
            company: createHmac("sha256", vaultKeys().directoryKey)
              .update(`personal-login-v1:${scope.companyId.toLowerCase()}`)
              .digest("hex"),
          }),
          limits,
          ...(generation && { generation, prompt: "Reply with exactly OK." }),
        },
        signal,
        login,
      );
      signal.throwIfAborted();
      if (!reply || typeof reply !== "object") throw new Error("personal_response");
      return reply as Record<string, unknown>;
    };
    if (operation === "probe") {
      if (!personalQuestionsEnabled(provider)) return { state: "unavailable" };
      let generation: string | undefined;
      const verified = await routeAi({
        health: false,
        payment: {
          kind: "personal",
          async connectionActive() {
            const result = await call("status");
            if (
              result.state !== "connected" ||
              typeof result.generation !== "string" ||
              !result.generation
            )
              return false;
            generation = result.generation;
            return true;
          },
        },
        provider: {
          region: "US",
          async send() {
            if (!generation || (await accountDirectory(scope, provider)) !== directory)
              throw new Error("personal_session");
            const reply = await call("probe", generation);
            return { value: reply.answer === "OK" && reply.generation === generation, cost: 0 };
          },
        },
      });
      return { state: verified ? "verified" : "failed" };
    }
    const reply = await call(operation);
    if (login) return { state: reply.state === "available" ? "available" : "failed" };
    if (operation === "connect" && typeof reply.login === "string") {
      const url = new URL(reply.login);
      if (
        url.origin === executor.loginOrigin &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !url.search &&
        /^\/login\/[A-Za-z0-9_-]{16,128}$/.test(url.pathname)
      ) {
        if ((await accountDirectory(scope, provider)) !== directory) return { state: "failed" };
        login = { attempt: url.pathname.slice(7), code: "" };
        const details = await call("connect");
        if (typeof details.address !== "string" || details.address.length > 4096)
          return { state: "failed" };
        const address = new URL(details.address);
        const hosts = {
          Claude: [
            "claude.com",
            "claude.ai",
            "platform.claude.com",
            "console.anthropic.com",
            "platform.claude.ai",
          ],
          Gemini: ["accounts.google.com", "antigravity.google"],
          OpenAI: ["auth.openai.com", "chatgpt.com"],
          Grok: ["accounts.x.ai", "auth.x.ai", "grok.com", "code.grok.com"],
        };
        if (
          address.protocol !== "https:" ||
          address.username ||
          address.password ||
          address.hash ||
          !hosts[provider].includes(address.host)
        )
          return { state: "failed" };
        if (
          details.manual === true &&
          typeof details.next === "string" &&
          /^[A-Za-z0-9_-]{32}$/.test(details.next)
        )
          return { state: "available", challenge: { address: address.href, next: details.next } };
        if (
          details.manual === false &&
          typeof details.device === "string" &&
          /^(?:[A-Z0-9]{3,6}-[A-Z0-9]{3,6}|[A-Z0-9]{6,12})$/.test(details.device)
        )
          return {
            state: "available",
            challenge: {
              address: address.href,
              device: details.device,
              ...(details.confirm === true && { confirm: true as const }),
            },
          };
      }
      return { state: "failed" };
    }
    if (operation === "connect" && reply.state === "busy") return { state: "busy" };
    if ((operation === "connect" || operation === "status") && reply.state === "pending")
      return { state: "pending" };
    if (reply.state === "unavailable") return { state: "unavailable" };
    // A stored profile that no longer signs in. Only status reports it.
    if (
      directory &&
      operation === "status" &&
      reply.state === "available" &&
      reply.expired === true
    )
      return { state: "expired" };
    if (reply.state === "available" && operation !== "connect") return { state: "available" };
    if (directory && reply.state === "connected" && operation !== "disconnect")
      return personalPrograms[provider].questions && reply.questions === true
        ? { state: "connected", questions: true }
        : { state: "connected" };
    return { state: "failed" };
  } catch {
    return { state: "failed" };
  }
}

/** Matches the executor's default ASK_SECONDS of 90, plus transport margin. */
const askTimeoutMs = 100000;

const limits = Object.freeze({
  timeoutMs: 30000,
  memoryMiB: 1024,
  processes: 32,
  diskMiB: 512,
  outputBytes: 65536,
});

/** The committed lease survives executor outages. No network I/O in a transaction.
 * Disconnect is idempotent and tombstones the directory, including pending logins. */
export async function cleanupPersonalAccounts(
  pool: pg.Pool,
  company: string,
  installation = personalInstallation(),
) {
  const executor = installation.official;
  if (!executor) return;
  const key = process.env.WEFT_VAULT_KEY ? vaultKeys().id : null;
  const batch = await withCompany(pool, company, async (client) => {
    const ready = await client.query(
      "select to_regprocedure('weft.ai_cleanup(text,uuid)') is not null as ok",
    );
    if (!ready.rows[0]?.ok) return [];
    return (
      await client.query<{ id: string; provider: Provider; directory: string }>(
        "select * from weft.ai_cleanup($1,null)",
        [key],
      )
    ).rows;
  });
  await Promise.all(
    batch.map(async ({ id, provider, directory }) => {
      try {
        const reply = await executor.run(
          { version: 1, provider, directory, operation: "disconnect", limits },
          AbortSignal.timeout(limits.timeoutMs),
        );
        if (reply && typeof reply === "object" && "state" in reply && reply.state === "available")
          await withCompany(pool, company, (client) =>
            client.query("select * from weft.ai_cleanup(null,$1)", [id]),
          );
      } catch {
        // Keep the row for retry. Executor errors may contain private information.
      }
    }),
  );
}

/** Server-only. The caller supplies live authorization for the exact context.
 * Account lookup revalidates the full session even when context is empty. */
export function personalQuestion(
  scope: VaultScope,
  provider: Provider,
  installation = personalInstallation(),
): QuestionAdapter {
  return async (request) => {
    // Refuse classified records before questionPrompt projects away metadata.
    // Only the dedicated health reader may supply protected fields.
    if (
      Object.keys(request).some(
        (key) => !["question", "context", "maxOutputBytes", "signal", "authorize"].includes(key),
      ) ||
      typeof request.question !== "string" ||
      !Array.isArray(request.context) ||
      request.context.some(
        (part) => !part || Object.keys(part).some((key) => key !== "kind" && key !== "text"),
      )
    )
      throw new Error("ai_policy");
    const context = request.context.map(({ kind, text }) => ({ kind, text }));
    return sendPersonal(scope, provider, { ...request, context }, installation);
  };
}

/** Server-only. The Settings test question: the person's own typed text and
 * nothing else. Its prompt has no context field (settingsQuestionPrompt). */
export function personalSettingsQuestion(
  scope: VaultScope,
  provider: Provider,
  installation = personalInstallation(),
): QuestionAdapter {
  return async (request) => {
    if (
      Object.keys(request).some(
        (key) => !["question", "context", "maxOutputBytes", "signal", "authorize"].includes(key),
      ) ||
      typeof request.question !== "string" ||
      !Array.isArray(request.context) ||
      request.context.length
    )
      throw new Error("ai_policy");
    return sendPersonal(
      scope,
      provider,
      { ...request, context: [] },
      installation,
      undefined,
      settingsQuestionPrompt,
    );
  };
}

/** Why a sent question has no answer. The executor picks from this closed list
 * only what it knows, and sends no text of the program. It is the cause of an ai_unanswered error. */
export const personalReasons = [
  "usage",
  "limited",
  "host",
  "turns",
  "held",
  "long",
  "unreadable",
  "output",
  "threads",
  "start",
  "provider",
  "server",
] as const;
export type PersonalReason = (typeof personalReasons)[number];

async function sendPersonal(
  scope: VaultScope,
  provider: Provider,
  request: AiQuestion,
  installation: PersonalInstallation,
  authorizeHealth?: () => Promise<boolean>,
  build: (input: AiQuestion) => string = questionPrompt,
) {
  let dispatchSignal: AbortSignal | undefined;
  let received = false;
  let unanswered = false;
  let why: PersonalReason | undefined;
  try {
    const executor = installation.official;
    if (!executor || !personalProviders.includes(provider) || !personalPrograms[provider].questions)
      throw Error();
    // The size limit applies to the prompt this route really sends, before any call.
    if (Buffer.byteLength(build(request)) > 65536) throw Error();
    // The status check and the question each have their own deadline, so a
    // slow status never shortens the time the provider has to answer.
    const status = AbortSignal.any([request.signal, AbortSignal.timeout(limits.timeoutMs)]);
    const signal = AbortSignal.any([
      request.signal,
      AbortSignal.timeout(limits.timeoutMs + askTimeoutMs),
    ]);
    signal.throwIfAborted();
    const directory = await accountDirectory(scope, provider);
    if (!directory) throw Error();
    const target = { provider, directory, limits };
    const person = createHmac("sha256", vaultKeys().directoryKey)
      .update("personal-ask-v2:" + scope.actor.id.toLowerCase())
      .digest("hex");
    const current = async () =>
      (await accountDirectory(scope, provider)) === directory &&
      (!authorizeHealth || (await authorizeHealth()) === true) &&
      (await request.authorize()) === true;
    let generation: string | undefined;
    const adapter: QuestionAdapter = async (input) =>
      routeAi({
        health: !!authorizeHealth,
        ...(authorizeHealth && { authorizeHealth }),
        payment: {
          kind: "personal",
          async connectionActive() {
            const reply = await executor.run(
              { ...target, version: 1, operation: "status" },
              status,
            );
            if (
              !reply ||
              typeof reply !== "object" ||
              !("state" in reply) ||
              reply.state !== "connected" ||
              !("questions" in reply) ||
              reply.questions !== true ||
              !("generation" in reply) ||
              typeof reply.generation !== "string" ||
              !/^[0-9a-f]{32}$/.test(reply.generation)
            )
              return false;
            generation = reply.generation;
            return true;
          },
        },
        provider: {
          region: "US",
          async send() {
            const prompt = build(input);
            if (!generation || !(await current())) throw Error();
            signal.throwIfAborted();
            const asked = AbortSignal.any([signal, AbortSignal.timeout(askTimeoutMs)]);
            // From here a lost response cannot establish whether the provider ran.
            dispatchSignal = asked;
            const result = await executor.run(
              {
                ...target,
                version: 2,
                operation: "ask",
                generation,
                person,
                prompt,
                maxOutputBytes: input.maxOutputBytes,
              },
              asked,
            );
            asked.throwIfAborted();
            if (
              !result ||
              typeof result !== "object" ||
              !("state" in result) ||
              result.state === "uncertain"
            )
              throw Error();
            received = true;
            unanswered = result.state === "unanswered";
            if (unanswered && "reason" in result)
              why = personalReasons.find((value) => value === result.reason);
            if (
              result.state !== "answered" ||
              !("generation" in result) ||
              result.generation !== generation ||
              !("answer" in result) ||
              typeof result.answer !== "string"
            )
              throw Error();
            return { value: result.answer, cost: 0 };
          },
        },
      });
    return await askQuestion(adapter, { ...request, signal, authorize: current });
  } catch {
    const uncertain = dispatchSignal && (!received || dispatchSignal.aborted);
    if (uncertain) throw new Error("ai_uncertain");
    // A received reply that is withheld afterwards was still sent and answered.
    throw new Error(unanswered || received ? "ai_unanswered" : "ai_policy", { cause: why });
  }
}

/** Personal subscriptions permit health data without a separate transfer grant.
 * A trusted field reader must reproduce exactly what this viewer can read now.
 * Never accept a client-supplied snapshot or use the ordinary text entry point. */
export async function askPersonalHealth(
  scope: VaultScope,
  provider: Provider,
  request: Omit<AiQuestion, "context">,
  subjects: readonly string[],
  readVisibleFields: (viewer: VaultScope, subject: string) => Promise<string | null>,
  installation = personalInstallation(),
) {
  const ids = [...subjects];
  if (!ids.length || ids.length > 32) throw new Error("ai_policy");
  const read = async () => {
    const context = [];
    for (const id of ids) {
      if (!(await canReadContact(scope.business, scope.companyId, scope.actor, id))) return null;
      const text = await readVisibleFields(scope, id);
      if (!text?.trim()) return null;
      context.push({ kind: "record" as const, text });
    }
    return context;
  };
  const context = await read();
  if (!context) throw new Error("ai_policy");
  return sendPersonal(
    scope,
    provider,
    { ...request, context },
    installation,
    async () => JSON.stringify(await read()) === JSON.stringify(context),
  );
}
