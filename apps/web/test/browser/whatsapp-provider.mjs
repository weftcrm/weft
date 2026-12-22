// SPDX-License-Identifier: AGPL-3.0-only
// Loaded only by serve:browser. No provider request escapes the test server.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "graph.facebook.com" && url.hostname !== "lookaside.fbsbx.com")
    return realFetch(input, options);
  if (url.pathname === "/v26.0/101/message_templates")
    return Response.json({
      data: [
        {
          name: "visit",
          language: "it",
          status: "APPROVED",
          components: [{ type: "BODY", text: "Ciao {{nome}}" }],
        },
      ],
    });
  if (url.pathname === "/v26.0/202/media") {
    const file = options?.body?.get("file");
    if (file?.type !== "application/pdf" || file.name !== "sample.pdf" || file.size !== 5000000)
      throw Error("Unexpected upload");
    return Response.json({ id: "333" });
  }
  if (url.pathname === "/v26.0/202/messages") {
    const message = JSON.parse(options.body);
    if (message.document?.id === "333" || message.text?.body === "Synthetic answer")
      return Response.json({ messages: [{ id: "wamid." + message.type }] });
  }
  throw Error("Unexpected provider call");
};
