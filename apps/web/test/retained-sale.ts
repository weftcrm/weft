// SPDX-License-Identifier: AGPL-3.0-only
import {
  closeImportSession,
  importPayment,
  importSalesRevision,
  openImportSession,
  type PersonActor,
  personRights,
} from "@weft/core";
import { sampleSalesRevision } from "@weft/core/testing";
import type pg from "pg";

export async function paidSale(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  subject: string,
) {
  const session = (adapterKind: "sales" | "payments") =>
    openImportSession(pool, company, actor, { adapterKind, source: "shop", batchKey: "review" });
  const sales = await session("sales");
  const sample = sampleSalesRevision(actor.id, [subject]);
  const order = await importSalesRevision(pool, company, actor, sales, {
    ...sample,
    sequence: 91,
    document: {
      ...sample.document,
      number: "ORD-2019/0091",
      title: "Mensola in rovere",
      lines: sample.document.lines.map((line) => ({ ...line, text: "Mensola" })),
    },
    sourceKey: "91",
    sourceTable: "orders",
  });
  await closeImportSession(pool, company, actor, sales, "completed");
  if (order.outcome !== "applied") throw new Error("Missing order");
  const payments = await session("payments");
  await importPayment(pool, company, actor, payments, {
    revision: order.targetId,
    kind: "receipt",
    amount: "1102",
    paidOn: "2019-10-12",
    createdAt: "2019-10-12T12:00:00Z",
    means: "card",
    authorId: actor.id,
    sourceKey: "91",
    sourceTable: "payments",
  });
  await closeImportSession(pool, company, actor, payments, "completed");
  return personRights(pool, company, actor, subject, "erase");
}
