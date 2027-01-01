// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { assistantFixture, fixtureCredential } from "../../src/assistant-demo.ts";
import { withCompany } from "../../src/context.ts";
import { proveCredential } from "../../src/credentials.ts";
import {
  addQuoteLine,
  createDeal,
  createOrder,
  createPriceList,
  createProduct,
  createQuote,
  createVariant,
  installOfficialPlugin,
  listPrices,
  selectRegime,
  setPrice,
  VENDITE_ID,
} from "../../src/index.ts";
import { startTargetPluginRunner } from "../../src/plugin-runner/index.ts";
import { LAUNCHER_SOCKET } from "../../src/plugin-runner/launcher-protocol.ts";
import { pluginMcpTools } from "../../src/plugin-runner/mcp-tools.ts";
import { startTargetSupervisor } from "../../src/plugin-runner/supervisor.ts";
import { createTestDatabase } from "../../src/testing.ts";
import { acceptQuoteFixture } from "../paper-fixture.ts";
import { interactiveCanary } from "./interactive-canary.ts";
import { approveBundle, readTestSigners } from "./test-approval.ts";

const [releaseRoot, artefactStore, signersPath] = process.argv.slice(2);
assert.ok(releaseRoot && artefactStore && signersPath);
assert.notEqual(process.getuid?.(), 0);
const digest = createHash("sha256")
  .update(await readFile(new URL("plugin.mjs", import.meta.url)))
  .digest("hex");
const signers = readTestSigners(await readFile(signersPath, "utf8"));
await approveBundle(artefactStore, digest, signers);
const supervisor = await startTargetSupervisor({ releaseRoot, artefactStore });
try {
  const outcome = await supervisor.run({
    digest,
    installation: randomUUID(),
    token: randomBytes(32).toString("hex"),
    async current() {
      return true;
    },
    async start(emit) {
      emit({});
    },
    async call() {
      throw new Error("unexpected_call");
    },
  });
  assert.equal(outcome, "complete");
} finally {
  await supervisor.close();
}
const business = new pg.Pool();
const jobs = new pg.Pool();
try {
  const runner = await startTargetPluginRunner(
    { releaseRoot, artefactStore, artefacts: {} },
    { business, jobs },
  );
  await runner.close();
} finally {
  await Promise.all([business.end(), jobs.end()]);
}
const db = await createTestDatabase();
const files = await mkdtemp(join(artefactStore, ".assistant-fixture-"));
try {
  const f = await assistantFixture(db);
  const viewer = [f.business, f.company, f.web] as const;
  for (const id of ["com.weft.tax-it", VENDITE_ID]) {
    assert.equal((await installOfficialPlugin(...viewer, id)).answer, "installed");
  }
  await selectRegime(...viewer, "it");
  const deal = await createDeal(...viewer, f.contact, "Deal");
  const product = await createProduct(...viewer, "Item");
  const variant = await createVariant(...viewer, product, "Blue");
  const prices = await createPriceList(...viewer, "Price list", "EUR", false);
  await setPrice(...viewer, prices, variant, 1000n);
  const price = (await listPrices(...viewer)).find(({ variantId }) => variantId === variant);
  assert.ok(price);
  const quote = await createQuote(...viewer, f.contact, "Visible quote");
  await addQuoteLine(...viewer, quote, {
    kind: "vendite.product",
    priceId: price.id,
    body: "Line",
    quantity: 1,
    category: "standard",
  });
  async function* upload() {
    yield Buffer.from(
      '--sheet\r\nContent-Disposition: form-data; name="file"; filename="signed.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\nsigned sheet\r\n--sheet--\r\n',
    );
  }
  await acceptQuoteFixture(
    f.runtime,
    ...viewer,
    quote,
    upload(),
    "multipart/form-data; boundary=sheet",
    files,
    null,
  );
  const order = await createOrder(...viewer, quote);
  const { token } = await fixtureCredential(f.admin, f.company, f.web.id, "read", "key");
  const config = { root: releaseRoot, socketPath: LAUNCHER_SOCKET };
  const refused = async () => {
    throw new Error("unexpected_database_access");
  };
  for (const [store, options] of [
    [undefined, config],
    [files, config],
    [artefactStore, { ...config, socketPath: join(files, "missing.sock") }],
    [artefactStore, { ...config, root: files }],
  ] as const) {
    assert.deepEqual(
      await pluginMcpTools(f.assistant, store, options)(
        f.company,
        token,
        AbortSignal.timeout(3000),
        refused,
      ),
      [],
    );
  }
  const transaction = <T>(work: (client: pg.PoolClient, person: string) => Promise<T>) =>
    withCompany(f.assistant, f.company, async (client) =>
      work(client, await proveCredential(client, { kind: "assistant", token })),
    );
  const tools = await pluginMcpTools(f.assistant, artefactStore, config)(
    f.company,
    token,
    AbortSignal.timeout(25_000),
    transaction,
  );
  assert.deepEqual(
    tools.map(({ tool }) => tool.name),
    ["sales_products_list", "sales_deals_list", "sales_quotes_list", "sales_orders_list"],
  );
  for (const [index, id] of [product, deal, quote, order].entries()) {
    const response = await tools[index]?.call({ limit: 1 });
    assert.ok(response?.output, response?.error ?? "assistant_tool_result_missing");
    assert.equal(response.output.references?.length, 1);
    assert.equal(response.output.references[0]?.id, id);
  }
  await interactiveCanary(db, f, releaseRoot, artefactStore, signers);
} finally {
  await rm(files, { recursive: true, force: true });
  await db.drop();
}
console.log("target launcher and all four assistant Sales lists verified");
