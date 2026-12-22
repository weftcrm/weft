// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import {
  checkStoredManifest,
  connectorAssetType,
  type ManifestConnector,
  parseBoundedJson,
  readMcpValue,
} from "@weft/plugin-manifest";
import { asViewer } from "../contacts.ts";
import { originalMediaType } from "../file-limits.ts";
import { isModelFormat, MODEL_FORMATS, ModelInputError, parseModelBytes } from "../model-assets.ts";
import { open } from "../two-factor.ts";
import { publicAddress } from "./dispatch.ts";
import { allowedOrigin, binding, type VaultScope, vaultKeys } from "./vault.ts";

type Rule = NonNullable<ManifestConnector["responses"]>[number];
interface Gate {
  authorization_context: string;
  card: unknown;
  reference: string;
  origin: string;
  key_id: string;
  sealed: Buffer;
  asset: string | null;
}

export function changeDelegation(
  { business, companyId, actor }: VaultScope,
  reference: string,
  action: string,
  enabled: boolean,
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (
        await client.query("select weft.connector_delegation($1,$2,$3) is not null as ok", [
          reference,
          action,
          enabled,
        ])
      ).rows[0].ok === true,
  );
}

export function connectorStatus(
  { business, companyId, actor }: VaultScope,
  installation: string,
  effect: string,
) {
  return asViewer(
    business,
    companyId,
    actor,
    async (client) =>
      (await client.query("select weft.connector_status($1,$2) as status", [installation, effect]))
        .rows[0].status as string | null,
  );
}

// Skip impossible alternatives before decoding large binary replies. A free-form
// STL header or an ignored OBJ line can also carry a document signature.
function matchesAnotherModel(bytes: Buffer, extension: string | undefined) {
  for (const format of MODEL_FORMATS) {
    if (format === extension) continue;
    if (format === "glb" && bytes.toString("ascii", 0, 4) !== "glTF") continue;
    if (format === "obj" && !bytes.includes("v ") && !bytes.includes("v\t")) continue;
    if (format === "ply" && !bytes.includes("ply")) continue;
    if (
      format === "stl" &&
      !(bytes.length >= 134 && (bytes.length - 84) % 50 === 0) &&
      !bytes.includes("vertex ") &&
      !bytes.includes("vertex\t")
    )
      continue;
    try {
      parseModelBytes(bytes, format);
      return true;
    } catch (error) {
      if (!(error instanceof ModelInputError)) throw error;
    }
  }
  return false;
}

// One bounded allocation, independent of chunk count or advertised length.
export async function receive(res: IncomingMessage, rule: Rule, signal: AbortSignal) {
  try {
    const media = res.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    const length = res.headers["content-length"];
    if (
      res.statusCode !== 200 ||
      res.headers["content-encoding"] ||
      !media ||
      (rule.kind === "json"
        ? media !== "application/json"
        : rule.mediaTypes?.length !== 1 || rule.mediaTypes[0]?.toLowerCase() !== media) ||
      (length !== undefined && (!/^\d+$/.test(length) || Number(length) > rule.maxBytes))
    )
      return;
    const buffer = Buffer.alloc(rule.maxBytes);
    let offset = 0;
    for await (const chunk of res) {
      signal.throwIfAborted();
      if (!Buffer.isBuffer(chunk) || chunk.length > buffer.length - offset) return;
      offset += chunk.copy(buffer, offset);
    }
    signal.throwIfAborted();
    if (!offset || !res.complete || (length !== undefined && Number(length) !== offset)) return;
    const bytes = buffer.subarray(0, offset);
    if (rule.kind === "asset") {
      if (connectorAssetType(rule.extension) !== media) return;
      const storageType = originalMediaType(bytes);
      if (storageType !== (isModelFormat(rule.extension) ? "application/octet-stream" : media))
        return;
      if (isModelFormat(rule.extension)) parseModelBytes(bytes, rule.extension);
      if (matchesAnotherModel(bytes, rule.extension)) return;
      return { bytes, storageType };
    }
    const parsed = parseBoundedJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!("value" in parsed) || !rule.schema) return;
    const value = readMcpValue(parsed.value, rule.schema);
    if (value !== undefined) return { value };
  } catch {
    return;
  } finally {
    res.destroy();
  }
}

export async function dispatchResponse(
  scope: VaultScope,
  installation: string,
  tokenHash: Buffer,
  target: string,
  params: Readonly<Record<string, unknown>>,
  parent: AbortSignal,
) {
  try {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(5000)]);
    const { business, companyId, actor } = scope;
    const { connector, action, effect, subjects } = params;
    const keys = vaultKeys();
    let authorizationMac: string | undefined;
    const body = JSON.stringify(params.body);
    const gate = (phase: string, reference?: string, bytes?: Buffer, storageType?: string) =>
      asViewer(business, companyId, actor, async (client) => {
        signal.throwIfAborted();
        const result = await client.query<Gate>(
          "select * from weft.connector_response($1,$2,$3,$4,$5,$6,$7)",
          [
            installation,
            tokenHash,
            target,
            JSON.stringify({ connector, action, effect, subjects, authorizationMac, storageType }),
            phase,
            reference,
            bytes,
          ],
        );
        signal.throwIfAborted();
        const row = result.rows[0];
        if (!row) return;
        // Keep the key outside SQL. A changed snapshot rolls back even a successful save.
        const mac = createHmac("sha256", keys.authorizationKey)
          .update(row.authorization_context)
          .digest("hex");
        if (phase === "prepare") authorizationMac = mac;
        else if (mac !== authorizationMac) throw new Error("authorization changed");
        return row;
      });
    const prepared = await gate("prepare");
    if (!prepared) return;
    const checked = checkStoredManifest(prepared.card);
    if (!checked.ok) return;
    const spec = checked.manifest.connectors.find((item) => item.id === connector);
    const rule = spec?.responses?.find((item) => item.action === action);
    if (
      !spec ||
      !rule ||
      typeof effect !== "string" ||
      !allowedOrigin(spec, prepared.origin) ||
      (body !== undefined &&
        (rule.method === "GET" || Buffer.byteLength(body) > 1024 * spec.maxBodyKb))
    )
      return;
    const url = new URL(prepared.origin);
    const addresses = await Promise.race([
      resolve4(url.hostname),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }),
      ),
    ]);
    const address = addresses[0];
    if (!address || !addresses.every(publicAddress)) return;
    if (keys.id !== prepared.key_id) return;
    const claim = await gate("claim", prepared.reference);
    if (!claim || claim.origin !== prepared.origin || claim.key_id !== keys.id) return;
    const token = open(
      keys.key,
      claim.sealed,
      binding(companyId, installation, spec, claim.origin, claim.reference, keys.id),
    );
    if (!token) return;
    const response = await new Promise<Awaited<ReturnType<typeof receive>>>((resolve) => {
      try {
        signal.throwIfAborted();
        const req = request(
          {
            hostname: address,
            servername: url.hostname,
            port: url.port || 443,
            path: rule.path,
            method: rule.method,
            agent: false,
            signal,
            headers: {
              host: url.host,
              "idempotency-key": effect,
              authorization: "Bearer " + token.toString(),
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
          },
          (res) => {
            receive(res, rule, signal).then(resolve, () => resolve(undefined));
          },
        );
        req.on("error", () => resolve(undefined));
        req.end(body);
      } finally {
        token.fill(0);
      }
    });
    if (!response) return;
    const saved = await gate("save", prepared.reference, response.bytes, response.storageType);
    signal.throwIfAborted();
    if (!saved) return;
    return rule.kind === "json" ? response.value : { assetId: saved.asset };
  } catch {
    return;
  }
}
