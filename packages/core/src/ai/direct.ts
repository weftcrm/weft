// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { type VaultScope, vaultKeys } from "../connectors/vault.ts";
import { asViewer } from "../contacts.ts";
import { open, seal } from "../two-factor.ts";
import { type DirectId, directProviders, generate, modelsFor } from "./direct-http.ts";
import { type HealthInput, healthConsent, healthPrompt } from "./health.ts";
import { type AiQuestion, askQuestion, type QuestionAdapter, questionPrompt } from "./question.ts";
import { routeAi } from "./router.ts";

export type { DirectId };
export const directDestinations = Object.keys(directProviders) as DirectId[];
type Usage = { input: number; output: number; ticks: number | null };
type Settings = {
  revision: string;
  id: DirectId;
  acknowledged: boolean;
  active: boolean;
  model: string;
  limit: number;
  roles: string[];
  health: boolean;
  usage: Usage | null;
};
function db<T>(
  s: VaultScope,
  op: string,
  revision: string | null = null,
  request: string | null = null,
  data?: unknown,
  secret?: Buffer,
) {
  return asViewer(
    s.business,
    s.companyId,
    s.actor,
    async (c) =>
      (
        await c.query("select weft.direct_ai($1,$2,$3,$4,$5) result", [
          op,
          revision,
          request,
          data,
          secret,
        ])
      ).rows[0]?.result as T | null,
  );
}
export const availableDirect = (s: VaultScope) =>
  db<Pick<Settings, "revision" | "id" | "model" | "limit" | "health">>(s, "available");
export const directTotals = (s: VaultScope) =>
  db<(Usage & { supplier: DirectId; revision: string })[]>(s, "totals");
export const directSettings = (s: VaultScope) => db<Settings>(s, "read");
export const removeDirect = (s: VaultScope, revision: string) => db<boolean>(s, "remove", revision);
const binding = (s: VaultScope, v: Settings) =>
  JSON.stringify([
    "direct",
    s.companyId,
    v.id,
    v.revision,
    v.model,
    v.limit,
    v.roles,
    v.health,
    v.active,
    v.acknowledged,
  ]);
async function save(s: VaultScope, expected: string | null, v: Settings, key: string) {
  const plain = Buffer.from(key);
  try {
    return await db<boolean>(
      s,
      "save",
      expected,
      null,
      v,
      seal(vaultKeys().key, plain, binding(s, v)),
    );
  } finally {
    plain.fill(0);
  }
}
export async function connectDirect(
  s: VaultScope,
  revision: string | null,
  id: DirectId,
  key: string,
  accepted: boolean,
) {
  if (
    revision !== null ||
    !Object.hasOwn(directProviders, id) ||
    !/^[a-zA-Z0-9._~+/-]{8,4096}=*$/.test(key) ||
    key.length > 4096 ||
    (directProviders[id].region === "US" && accepted !== true)
  )
    return false;
  return save(
    s,
    revision,
    {
      revision: randomUUID(),
      id,
      acknowledged: directProviders[id].region === "US" && accepted === true,
      model: "",
      limit: 512,
      roles: [],
      health: false,
      active: false,
      usage: null,
    },
    key,
  );
}
async function credential(s: VaultScope, revision: string, op: "test" | "claim", request?: string) {
  const row = await db<Settings & { cipher: string; receipt: string; busy?: boolean }>(
    s,
    op,
    revision,
    request,
  );
  if (row?.busy) throw Error("ai_busy");
  if (!row) throw Error("ai_policy");
  let plain: Buffer | undefined;
  try {
    if (!Object.hasOwn(directProviders, row.id)) throw Error("ai_policy");
    plain = open(vaultKeys().key, Buffer.from(row.cipher, "hex"), binding(s, row));
    if (!plain) throw Error("ai_policy");
  } catch {
    if (op === "claim" && request) await settle(s, revision, request, row.receipt, null);
    throw Error("ai_policy");
  }
  try {
    return {
      id: row.id,
      receipt: row.receipt,
      acknowledged: row.acknowledged,
      model: row.model,
      limit: row.limit,
      health: row.health,
      key: plain.toString(),
    };
  } finally {
    plain.fill(0);
  }
}
export async function directModels(s: VaultScope, revision: string) {
  const { id, key } = await credential(s, revision, "test");
  return modelsFor(id, key);
}
async function dispatch(
  v: Awaited<ReturnType<typeof credential>>,
  prompt: string,
  signal: AbortSignal,
  health: boolean,
  authorize: () => Promise<boolean>,
  record: (u: Usage) => void,
) {
  const { id, key, model, limit } = v;
  const region = directProviders[id].region;
  return routeAi({
    payment: { kind: "own-key" },
    health,
    selected: region,
    acknowledged: v.acknowledged,
    selectedProvider: id,
    authorizeHealth: async (r) => r === "EU" && v.health && (await authorize()),
    provider: {
      id,
      region,
      send: async () => {
        if ((await authorize()) !== true) throw Error("ai_policy");
        return { cost: 0, value: await generate(id, key, model, prompt, limit, signal, record) };
      },
    },
  });
}
export async function activateDirect(
  s: VaultScope,
  revision: string,
  selection: Pick<Settings, "model" | "limit" | "roles" | "health">,
) {
  const { model, limit, roles, health } = selection;
  const { id, key, acknowledged } = await credential(s, revision, "test");
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 8192 ||
    !roles.length ||
    roles.some((r) => !/^[0-9a-f-]{36}$/.test(r)) ||
    (health && directProviders[id].region !== "EU") ||
    !(await modelsFor(id, key)).includes(model)
  )
    return false;
  const testing = {
    acknowledged,
    id,
    revision: randomUUID(),
    model,
    limit,
    roles,
    health,
    active: false,
    usage: null,
  };
  const current = async () => (await directSettings(s))?.revision === revision;
  const deadline = AbortSignal.timeout(300000);
  const probe = await db<{ busy?: boolean; receipt: string }>(
    s,
    "probe",
    revision,
    testing.revision,
  );
  if (probe?.busy) throw Error("ai_busy");
  if (!probe?.receipt) return false;
  let usage: Usage | null = null;
  try {
    await dispatch(
      { ...testing, key, receipt: probe.receipt },
      "Reply with OK.",
      deadline,
      false,
      current,
      (u) => {
        usage = u;
      },
    );
    deadline.throwIfAborted();
  } catch (error) {
    await settle(s, testing.revision, testing.revision, probe.receipt, usage).catch(() => {});
    throw error;
  }
  // Settle before activating. A failed settlement leaves the previous
  // settings in force, so the refusal shown to the owner stays true.
  await settle(s, testing.revision, testing.revision, probe.receipt, usage);
  return save(s, revision, { ...testing, active: true }, key);
}
async function settle(
  s: VaultScope,
  revision: string,
  request: string,
  receipt: string,
  usage: Usage | null,
) {
  if (!(await db(s, "finish", revision, request, { receipt, ...usage }))) throw Error("ai_policy");
}
type Call = { revision: string; requestId: string };
async function run(
  s: VaultScope,
  { revision, requestId }: Call,
  q: AiQuestion | HealthInput,
  signal: AbortSignal,
) {
  // A stalled authorization must never dispatch after the six-minute slot expires.
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
  const v = await credential(s, revision, "claim", requestId);
  let usage: Usage | null = null;
  try {
    const current = async () => !!(await db(s, "use", revision));
    const prepare = async () => {
      if ("question" in q) return questionPrompt(q);
      if (!v.health || (v.id !== "openai" && v.id !== "mistral")) throw Error("ai_policy");
      return healthPrompt(s, v.id, q);
    };
    const prompt = await prepare();
    const authorize = async () =>
      ("question" in q ? (await q.authorize()) === true : true) &&
      (await prepare()) === prompt &&
      (await current());
    const { text } = await dispatch(v, prompt, deadline, !("question" in q), authorize, (u) => {
      usage = u;
    });
    deadline.throwIfAborted();
    if (!(await authorize())) throw Error("ai_policy");
    return text;
  } finally {
    await settle(s, revision, requestId, v.receipt, usage);
  }
}
/** One question adapter bound to one request ID. A repeated ID is refused by the claim. */
export function directAdapter(s: VaultScope, call: Call): QuestionAdapter {
  return (q) => run(s, call, q, q.signal);
}

/** The providers a health request may use, as in healthDirect. */
export const healthProvider = (id: string): id is "openai" | "mistral" =>
  id === "openai" || id === "mistral";

/** Same question path, classified as possible health data about one contact.
 * Needs an EU key with health on and that contact's two consents. */
export function directHealthQuestionAdapter(
  s: VaultScope,
  call: Call,
  subject: string,
): QuestionAdapter {
  return async (q) => {
    const deadline = AbortSignal.any([q.signal, AbortSignal.timeout(300000)]);
    const v = await credential(s, call.revision, "claim", call.requestId);
    let usage: Usage | null = null;
    try {
      if (!v.health || !healthProvider(v.id)) throw Error("ai_policy");
      const provider = v.id;
      const consented = () => healthConsent(s, provider, subject);
      if (!(await consented())) throw Error("ai_policy");
      const current = async () => !!(await db(s, "use", call.revision));
      const prompt = questionPrompt(q);
      // Asked again right before the HTTP call, and before the answer is kept.
      const authorize = async () =>
        (await consented()) &&
        (await q.authorize()) === true &&
        questionPrompt(q) === prompt &&
        (await current());
      const { text } = await dispatch(v, prompt, deadline, true, authorize, (u) => {
        usage = u;
      });
      deadline.throwIfAborted();
      if (!(await authorize())) throw Error("ai_policy");
      return text;
    } finally {
      await settle(s, call.revision, call.requestId, v.receipt, usage);
    }
  };
}
export function questionDirect(s: VaultScope, call: Call, question: AiQuestion) {
  return askQuestion(directAdapter(s, call), question);
}
export function healthDirect(s: VaultScope, call: Call, input: HealthInput, signal: AbortSignal) {
  return run(
    s,
    call,
    { installation: input.installation, action: input.action, people: input.people },
    signal,
  );
}
