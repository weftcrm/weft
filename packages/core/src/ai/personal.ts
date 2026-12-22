// SPDX-License-Identifier: AGPL-3.0-only

import { createHmac } from "node:crypto";
import { request as http } from "node:http";
import { request as https } from "node:https";
import type pg from "pg";
import { accountDirectory, newDirectory } from "../connectors/accounts.ts";
import { type VaultScope, vaultKeys } from "../connectors/vault.ts";
import { withCompany } from "../context.ts";
import { personalProviders, personalQuestionsEnabled } from "./programs.ts";
import { routeAi } from "./router.ts";

type Provider = (typeof personalProviders)[number];
type Operation = "status" | "connect" | "disconnect" | "probe";
type State = "busy" | "pending" | "available" | "connected" | "unavailable" | "verified" | "failed";
export interface PersonalResult {
  state: State;
  challenge?: { address: string; device?: string; next?: string };
}

/** The trusted installation service owns login and encrypted storage. It must
 * isolate each directory, enforce limits and delete it on disconnect. A probe
 * must atomically match the live generation, including after logout/relogin. */
export interface PersonalRequest {
  version: 1;
  provider: Provider;
  directory: string;
  company?: string;
  operation: Operation;
  limits: typeof limits;
  generation?: string;
  prompt?: string;
}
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
      // The executor reports account state. Only a probe runs a model.
      // Cleanup must remain possible even when a program is no longer admitted.
      if (
        request.operation !== "disconnect" &&
        request.operation !== "status" &&
        request.operation !== "connect" &&
        !personalQuestionsEnabled(request.provider)
      )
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
              if (size > limits.outputBytes) response.destroy(new Error("personal_size"));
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
    const signal = AbortSignal.timeout(operation === "status" ? 6000 : limits.timeoutMs);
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
            challenge: { address: address.href, device: details.device },
          };
      }
      return { state: "failed" };
    }
    if (operation === "connect" && reply.state === "busy") return { state: "busy" };
    if ((operation === "connect" || operation === "status") && reply.state === "pending")
      return { state: "pending" };
    if (reply.state === "unavailable") return { state: "unavailable" };
    if (reply.state === "available" && operation !== "connect") return { state: "available" };
    if (directory && reply.state === "connected" && operation !== "disconnect")
      return { state: "connected" };
    return { state: "failed" };
  } catch {
    return { state: "failed" };
  }
}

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
