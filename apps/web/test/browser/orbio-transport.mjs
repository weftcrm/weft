// SPDX-License-Identifier: AGPL-3.0-only
// Only the sealed browser server preloads this fixture. Reject attestation before inference.
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "eu.api.openai.com") {
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "fixture" }] });
    if (url.pathname === "/v1/chat/completions")
      return Response.json({
        choices: [{ finish_reason: "stop", message: { content: "OK." } }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      });
    throw Error("unexpected direct request");
  }
  if (url.hostname !== "api.orbio.so") return original(input, init);
  if (url.pathname === "/api/v1/incognito/models")
    return Response.json([{ provider: "orbio-private", id: "example", maxOutput: 42 }]);
  return Response.json({}, { status: 503 });
};
