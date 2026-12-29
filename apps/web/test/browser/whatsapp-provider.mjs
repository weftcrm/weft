// SPDX-License-Identifier: AGPL-3.0-only
// Loaded only by serve:browser. No provider request escapes the test server.
process.env.WEFT_OPENWA_ORIGIN = "https://bridge.example";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "bridge.example") {
    if (url.pathname === "/api/sessions/sales" || url.pathname === "/api/sessions/sales/start")
      return Response.json({ id: "sales", phone: "12025550100", status: "ready" });
    if (
      url.pathname === "/api/sessions/sales/messages/send-text" &&
      JSON.parse(options.body).chatId === "123@lid" &&
      options.headers["Idempotency-Key"]
    )
      return Response.json(
        { messageId: "web-reply", timestamp: Math.floor(Date.now() / 1000) },
        { status: 201 },
      );
    throw Error("Unexpected bridge call");
  }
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
        {
          name: "welcome",
          language: "it",
          status: "APPROVED",
          components: [{ type: "BODY", text: "Benvenuto {{nome}}" }],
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
