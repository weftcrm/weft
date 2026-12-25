// SPDX-License-Identifier: AGPL-3.0-only
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import manifest from "../release/manifest.json" with { type: "json" };
import { googlePlaces, isAddressId } from "../src/provider.ts";

const session = "4c0e4a5e-1f0f-4a53-9d0e-2f6b8f1f7a10";
const call = (transport: typeof fetch, signal?: AbortSignal) => ({
  key: "synthetic-key",
  session,
  language: "it",
  transport,
  signal,
});
const found = (...texts: unknown[]) => ({
  suggestions: texts.map((text, at) => ({
    placePrediction: { placeId: `invented_${at}`, text: { text } },
  })),
});

it("names the connector of its manifest", () => {
  expect(manifest.id).toBe(googlePlaces.plugin);
  expect(manifest.connectors).toEqual([
    expect.objectContaining({ ...googlePlaces.connector, baseUrl: googlePlaces.origin }),
  ]);
});

it("sends the text of the address and nothing about the contact", async () => {
  const transport = vi.fn<typeof fetch>(async () => Response.json(found("Via Inventata 1, Prova")));
  expect(await googlePlaces.suggest("via inven", call(transport))).toEqual({
    ok: true,
    value: [{ id: "invented_0", text: "Via Inventata 1, Prova" }],
  });
  const [url, init] = transport.mock.calls[0] ?? [];
  expect(url).toBe("https://places.googleapis.com/v1/places:autocomplete");
  expect(JSON.parse(String(init?.body))).toEqual({
    input: "via inven",
    sessionToken: session,
    languageCode: "it",
    includedPrimaryTypes: ["street_address", "premise", "subpremise", "route"],
  });
  expect(init).toMatchObject({
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: {
      "X-Goog-Api-Key": "synthetic-key",
      "X-Goog-FieldMask":
        "suggestions.placePrediction.placeId,suggestions.placePrediction.text.text",
    },
  });
});

it("ends the session with the choice and asks only for the address", async () => {
  const transport = vi.fn<typeof fetch>(async () =>
    Response.json({ formattedAddress: "Via Inventata, 1, 00000 Prova PR, Italia" }),
  );
  expect(await googlePlaces.complete("invented_0", call(transport))).toEqual({
    ok: true,
    value: "Via Inventata, 1, 00000 Prova PR, Italia",
  });
  const [url, init] = transport.mock.calls[0] ?? [];
  expect(url).toBe(
    `https://places.googleapis.com/v1/places/invented_0?languageCode=it&sessionToken=${session}`,
  );
  expect(init).toMatchObject({ method: "GET", redirect: "error" });
  expect(init?.headers).toMatchObject({ "X-Goog-FieldMask": "formattedAddress" });
  expect(init?.body).toBeUndefined();
});

it("keeps at most five suggestions and drops what it cannot read", async () => {
  const many = found(
    "a 1",
    "a 2",
    "",
    null,
    "a\u00073",
    "x".repeat(501),
    "a 4",
    "a 5",
    "a 6",
    "a 7",
  );
  const odd = { suggestions: [{ placePrediction: { placeId: "../x", text: { text: "b" } } }, {}] };
  const read = async (answer: unknown) =>
    googlePlaces.suggest(
      "via",
      call(async () => Response.json(answer)),
    );
  expect(await read(many)).toMatchObject({
    value: [{ text: "a 1" }, { text: "a 2" }, { text: "a 4" }, { text: "a 5" }, { text: "a 6" }],
  });
  expect(await read(odd)).toEqual({ ok: true, value: [] });
  expect(await read({})).toEqual({ ok: true, value: [] });
  expect(await read({ suggestions: "x" })).toEqual({ ok: false, problem: "away" });
  expect(
    await googlePlaces.complete(
      "a",
      call(async () => Response.json({})),
    ),
  ).toEqual({
    ok: false,
    problem: "away",
  });
});

it("never puts anything but an id in the address of the provider", () => {
  for (const id of ["", "a/b", "a?b", "..", "a b", "a".repeat(513), null, 1])
    expect(isAddressId(id)).toBe(false);
  const transport = vi.fn<typeof fetch>();
  expect(() => googlePlaces.complete("../x", call(transport))).toThrow("Invalid address id");
  expect(transport).not.toHaveBeenCalled();
});

it("says what the owner can act on, and never the error itself", async () => {
  for (const [status, reason, problem] of [
    [400, '{"error":{"details":[{"reason":"API_KEY_INVALID"}]}}', "refused"],
    [400, '{"error":{"status":"INVALID_ARGUMENT"}}', "away"],
    [403, "key synthetic-key", "refused"],
    [429, "key synthetic-key", "quota"],
    [500, "key synthetic-key", "away"],
  ] as const)
    expect(
      await googlePlaces.suggest(
        "via",
        call(async () => new Response(reason, { status })),
      ),
    ).toEqual({ ok: false, problem });
  expect(
    await googlePlaces.suggest(
      "via",
      call(async () => {
        throw new Error("synthetic-key");
      }),
    ),
  ).toEqual({ ok: false, problem: "away" });
});

it("stops with the person, and by itself after three seconds", async () => {
  const waiting: typeof fetch = (_, init) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const person = new AbortController();
  const left = googlePlaces.suggest("via", call(waiting, person.signal));
  person.abort();
  expect(await left).toEqual({ ok: false, problem: "away" });
  const patience = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(patience.signal);
  try {
    const slow = googlePlaces.suggest("via", call(waiting));
    expect(timeout).toHaveBeenCalledWith(3000);
    patience.abort();
    expect(await slow).toEqual({ ok: false, problem: "away" });
  } finally {
    timeout.mockRestore();
  }
});

/** What the provider makes of a server on this computer, asked with the real fetch. */
async function served(answer: RequestListener) {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await googlePlaces.suggest(
      "via",
      call((_, init) => fetch(`http://127.0.0.1:${port}`, init)),
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

it("stops reading an answer that never ends, whatever its status", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(new AbortController().signal);
  try {
    for (const status of [200, 400]) {
      let closed: Promise<unknown> | undefined;
      const answer = await served((_, response) => {
        closed = new Promise((resolve) => response.once("close", resolve));
        response.writeHead(status, { "Content-Type": "application/json" });
        // A bad key at the start does not make the rest worth reading.
        response.write('{"reason":"API_KEY_INVALID","suggestions":[],"more":"');
        const more = () => {
          while (!response.destroyed && response.write("x".repeat(1024)));
        };
        response.on("drain", more);
        more();
      });
      expect(answer, String(status)).toEqual({ ok: false, problem: "away" });
      await closed;
    }
  } finally {
    timeout.mockRestore();
  }
});

it("counts the bytes of a compressed answer after it is opened", async () => {
  const packed = (size: number) => {
    const text = JSON.stringify({ ...found("Via Inventata 1"), more: "" });
    return gzipSync(text.replace(/"}$/, `${"x".repeat(size - text.length)}"}`));
  };
  const read = (body: Buffer) =>
    served((_, response) => {
      response.writeHead(200, { "Content-Encoding": "gzip" });
      response.end(body);
    });
  expect(packed(32 * 1024 + 1).length, "small on the way").toBeLessThan(1024);
  expect(await read(packed(32 * 1024 + 1))).toEqual({ ok: false, problem: "away" });
  expect(await read(packed(32 * 1024))).toMatchObject({ value: [{ text: "Via Inventata 1" }] });
});

it("has one time for the whole answer, also when the body comes a byte at a time", async () => {
  const patience = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(patience.signal);
  try {
    const answer = await served((_, response) => {
      response.writeHead(200);
      const drip = setInterval(() => response.write(" "), 5);
      response.once("close", () => clearInterval(drip));
      setTimeout(() => patience.abort(), 60);
    });
    expect(answer).toEqual({ ok: false, problem: "away" });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(3000);
  } finally {
    timeout.mockRestore();
  }
});

it("reads five of the longest suggestions, and a letter cut between two pieces", async () => {
  const suggestions = Array.from({ length: 5 }, (_, at) => ({
    placePrediction: { placeId: `${at}`.repeat(512), text: { text: "語".repeat(500) } },
  }));
  const bytes = Buffer.from(JSON.stringify({ suggestions }, null, 2));
  const answer = await served((_, response) => {
    const cut = bytes.indexOf(Buffer.from("語")) + 1;
    response.write(bytes.subarray(0, cut));
    setTimeout(() => response.end(bytes.subarray(cut)), 20);
  });
  expect(answer).toEqual({
    ok: true,
    value: suggestions.map(({ placePrediction: { placeId, text } }) => ({
      id: placeId,
      text: text.text,
    })),
  });
});

it("tells the owner the same things in both languages", async () => {
  const { settings } = await import("../src/provider.ts");
  expect(Object.keys(settings.it)).toEqual(Object.keys(settings.en));
  for (const key of Object.keys(settings.en) as (keyof typeof settings.en)[])
    expect(settings.it[key].match(/\{\w+\}/g)?.sort(), key).toEqual(
      settings.en[key].match(/\{\w+\}/g)?.sort(),
    );
});
