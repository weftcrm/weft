// SPDX-License-Identifier: AGPL-3.0-only
import { checkStoredManifest } from "@weft/plugin-manifest";
import type { VaultScope } from "../connectors/vault.ts";
import { asViewer } from "../contacts.ts";

type Evidence = { state: string; version: number; proof: string; proofVersion: number };
export type HealthInput = {
  installation: string;
  action: string;
  people: readonly {
    subject: string;
    health: Evidence;
    provider: Evidence;
    values: Readonly<Record<string, number | string>>;
  }[];
};

type Destination = "surplus" | "orbio" | "openai" | "mistral";

/** The one consent check of every health request: the database validates the
 * contact's health consent and the consent for this provider, as of now, and
 * returns the installed card only when both hold for every person. */
async function healthCard(
  scope: VaultScope,
  destination: Destination,
  installation: string,
  bindings: unknown,
): Promise<unknown> {
  return asViewer(scope.business, scope.companyId, scope.actor, async (client) => {
    const result = await client.query("select weft.ai_health_card($1,$2,$3) card", [
      installation,
      destination,
      JSON.stringify(bindings),
    ]);
    return result.rows[0]?.card;
  });
}

/** Free text about one contact: find the evidence that contact holds, then ask
 * the same check as a structured health request. */
export async function healthConsent(
  scope: VaultScope,
  destination: "openai" | "mistral",
  subject: string,
): Promise<boolean> {
  const held = await asViewer(scope.business, scope.companyId, scope.actor, async (client) => {
    const result = await client.query("select weft.ai_health_subject($1,$2) held", [
      destination,
      subject,
    ]);
    return result.rows[0]?.held;
  });
  if (!held) return false;
  const { installation, health, provider } = held;
  return !!(await healthCard(scope, destination, installation, [{ subject, health, provider }]));
}

// Rebuild from the installed schema on every check. Only the instruction and
// validated measurements/categories cross the network boundary.
export async function healthPrompt(
  scope: VaultScope,
  destination: Destination,
  input: HealthInput,
) {
  if (
    !Array.isArray(input?.people) ||
    !input.people.length ||
    input.people.length > 32 ||
    typeof input.action !== "string"
  )
    throw Error("ai_policy");
  const bindings = input.people.map(({ subject, health, provider }) => ({
    subject,
    health,
    provider,
  }));
  const card = await healthCard(scope, destination, input.installation, bindings);
  const checked = checkStoredManifest(card);
  const actions = checked.ok ? checked.manifest.data.consentEvidence?.ai?.actions : null;
  const schema = actions && Object.hasOwn(actions, input.action) ? actions[input.action] : null;
  if (!schema) throw Error("ai_policy");
  const measurements = input.people.map(({ values }) => {
    if (!values || Object.keys(values).length !== schema.fields.length) throw Error("ai_policy");
    return schema.fields.map(({ name, unit, min, max, decimals, values: allowed }) => {
      if (!Object.hasOwn(values, name)) throw Error("ai_policy");
      const value = values[name];
      if (
        unit &&
        typeof value === "number" &&
        min !== undefined &&
        max !== undefined &&
        decimals !== undefined &&
        value >= min &&
        value <= max &&
        Number(value.toFixed(decimals)) === value
      )
        return { name, value, unit };
      if (allowed && typeof value === "string" && allowed.includes(value)) return { name, value };
      throw Error("ai_policy");
    });
  });
  return JSON.stringify({ instruction: schema.instruction, measurements });
}
