// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import {
  metaChallenge as challenge,
  maxBytes,
  receiveMetaWebhook as receive,
} from "../src/connectors/meta-webhook.ts";

const secret = Buffer.from("synthetic");
const body = JSON.stringify({ entry: [] });
function post(payload: string, signed = body) {
  return new Request("https://example.test", {
    method: "POST",
    body: payload,
    headers: {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(signed).digest("hex"),
    },
  });
}
test("authenticates exact bytes before parsing batches", async () => {
  let saves = 0;
  expect(
    await receive(post(body + " "), secret, async () => {
      saves++;
    }),
  ).toBe(403);
  expect(
    await receive(post(body), secret, async (batch) => {
      saves++;
      expect(batch.toString()).toBe(body);
    }),
  ).toBe(200);
  expect(saves).toBe(1);
  await expect(
    receive(post(body), secret, async () => {
      throw Error("rollback");
    }),
  ).rejects.toThrow("rollback");
});
test("limits the stream and validates the subscription", async () => {
  expect(
    await receive(post("x".repeat(maxBytes + 1)), secret, async () => {
      throw Error();
    }),
  ).toBe(413);
  const url = new URL(
    "https://example.test?hub.verify_token=synthetic&hub.mode=subscribe&hub.challenge=12",
  );
  expect(challenge(url, secret)).toBe("12");
  expect(challenge(url, Buffer.from("different"))).toBeNull();
});
test("accepts exactly four MiB and bounds concurrent stores", async () => {
  const payload = "x".repeat(4 * 1024 * 1024);
  expect(
    await receive(post(payload, payload), secret, async (raw) => {
      expect(raw.length).toBe(4194304);
    }),
  ).toBe(200);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hold = () => receive(post(body), secret, () => gate);
  const first = hold(),
    second = hold();
  try {
    expect(await receive(post(body), secret, async () => {})).toBe(503);
  } finally {
    release();
    await Promise.all([first, second]);
  }
});
test("detects documents from private bytes and refuses active content", async () => {
  const { documentOf } = await import("../src/whatsapp.ts");
  const pdf = Buffer.alloc(5000000);
  pdf.write("%PDF-1.4");
  expect(documentOf(pdf, "a/b.pdf")).toMatchObject({
    name: "ab.pdf",
    type: "application/pdf",
    kind: "document",
  });
  expect(documentOf(Buffer.from([255, 216, 255, 1, 2, 3, 4, 5]), "image.pdf").kind).toBe("image");
  expect(() => documentOf(Buffer.from("<html>bad</html>"), "invoice.pdf")).toThrow();
});

test("counts only completely authenticated oversized bodies", async () => {
  const payload = "x".repeat(maxBytes + 1);
  let counted = 0;
  for (const signed of [body, payload]) {
    expect(
      await receive(
        post(payload, signed),
        secret,
        async () => {
          throw Error("unexpected store");
        },
        async () => {
          counted++;
        },
      ),
    ).toBe(413);
    expect(counted).toBe(signed === body ? 0 : 1);
  }
});
