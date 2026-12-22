// SPDX-License-Identifier: AGPL-3.0-only
// Preloaded only by the sealed browser fixture, never by the production server.
const original = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "api.surplusintelligence.ai") return original(input, init);
  const request = new Request(input, init);
  if (url.pathname === "/v1/prices" && request.method === "GET") {
    return Response.json({
      updated_at: new Date().toISOString(),
      models: [
        {
          model: "example",
          providers: [{ provider: "sample", pricing: { input: 1, output: 2, reasoning: 3 } }],
        },
      ],
    });
  }
  if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
    const body = await request.json();
    if (
      body.messages[0].content === "Reply OK." &&
      body.model === "example" &&
      JSON.stringify(body.provider) === '["sample"]'
    ) {
      return Response.json(
        { model: "example", choices: [{ message: { content: "OK" } }] },
        { headers: { "x-si-provider-family": "sample", "x-si-served-by": "marketplace" } },
      );
    }
  }
  throw Error("Unexpected synthetic request");
};
