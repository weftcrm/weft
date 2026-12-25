// SPDX-License-Identifier: AGPL-3.0-only
// The outside addresses that an official card states, against those written in its adapter. It
// cannot see an address that the company sets, so `chosen` is stated here by hand, nor one that a
// provider sends in an answer.
import { glob, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { listedOfficialPlugins } from "../src/plugin-integrity/index.ts";

const repository = fileURLToPath(new URL("../../..", import.meta.url));
/** The part of the core that speaks for a plugin. */
const CORE: Record<string, readonly string[]> = {
  email: ["conversation-mail"],
  "google-address": ["address"],
  "google-calendar": ["calendar"],
  meta: ["meta"],
  orbio: ["ai/orbio"],
  sms: ["sms"],
  surplus: ["ai/surplus"],
  "whatsapp-business": ["whatsapp"],
  "whatsapp-web": ["web-lines"],
};
/** Links that a person opens, not addresses that Weft calls. */
const PAGES = /^https:\/\/(docs\.seven\.io|www\.seven\.io|www\.surplusintelligence\.ai)$/;
const CHOSEN = ["email", "whatsapp-web"];

it("states every outside address of the official plugins and no other", async () => {
  for (const { folder, touches } of listedOfficialPlugins()) {
    const found = new Set<string>(CHOSEN.includes(folder) ? ["chosen"] : []);
    const files = (CORE[folder] ?? []).map((name) => `packages/core/src/${name}.ts`);
    for await (const file of glob(`plugins/${folder}/src/**/*.ts`, { cwd: repository }))
      files.push(file);
    for (const file of files) {
      const text = await readFile(`${repository}/${file}`, "utf8");
      for (const [origin] of text.matchAll(/https:\/\/[a-z0-9.-]+[a-z0-9]/g))
        if (!PAGES.test(origin)) found.add(origin);
    }
    const card = JSON.parse(
      await readFile(`${repository}/plugins/${folder}/release/manifest.json`, "utf8"),
    );
    for (const { baseUrl } of card.connectors ?? [])
      found.add(baseUrl === "configured-at-install" ? "chosen" : new URL(baseUrl).origin);
    expect([...(touches?.outside ?? [])].sort(), folder).toEqual([...found].sort());
  }
});
