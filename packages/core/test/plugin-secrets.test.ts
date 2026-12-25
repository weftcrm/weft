// SPDX-License-Identifier: AGPL-3.0-only
// A restored copy forgets the vault. A credential in the JSON of a plugin would
// stay, so no official plugin may declare a place for one there.
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";

const SECRET = /secret|token|passw|credential|api.?key|bearer|authorization/i;

/** Every key and text of a card that speaks of a credential. */
function named(value: unknown, path = ""): string[] {
  if (typeof value === "string") return SECRET.test(value) ? [`${path}=${value}`] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    const at = Array.isArray(value) ? path : `${path}.${key}`;
    return [...(SECRET.test(key) ? [at] : []), ...named(inner, at)];
  });
}

test("official plugins name a slot of the vault and hold no credential", () => {
  const plugins = new URL("../../../plugins/", import.meta.url);
  const found: Record<string, string[]> = {};
  let cards = 0;
  for (const entry of readdirSync(plugins, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const card = JSON.parse(
      readFileSync(new URL(`${entry.name}/release/manifest.json`, plugins), "utf8"),
    );
    cards++;
    const secrets = named(card);
    if (secrets.length > 0) found[entry.name] = secrets;
  }
  expect(cards).toBeGreaterThan(14);
  const slot = ".connectors.secretRef";
  expect(found).toEqual({
    email: [slot, `${slot}=mail_token`],
    "google-address": [slot],
    orbio: [slot],
    surplus: [slot],
  });
  // The same check sees a credential in a setting, a record or an address.
  expect(
    named({ data: { settings: { apiKey: "x" } }, url: "https://example.org/?token=x" }),
  ).toEqual([".data.settings.apiKey", ".url=https://example.org/?token=x"]);
});
