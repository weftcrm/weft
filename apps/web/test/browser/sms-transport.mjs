// SPDX-License-Identifier: AGPL-3.0-only
// Preloaded only by the sealed browser fixture, never by the production server.
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

let lost = false;

globalThis.__weftSmsTransport = async function sendSms(req) {
  const payload = JSON.parse(req.body);
  const to = String(payload.to ?? "");
  // The signature test reads the code the simulated phone received. The file is
  // made by the test in a private temporary folder and removed after it.
  if (process.env.WEFT_SMS_TEST_OUTBOX)
    appendFileSync(
      process.env.WEFT_SMS_TEST_OUTBOX,
      `${JSON.stringify({ to, text: String(payload.text ?? "") })}\n`,
    );
  // Simulate provider rejection for numbers ending in 0000
  if (to.endsWith("0000")) {
    return {
      status: 400,
      body: JSON.stringify({ success: "301", messages: [{ success: false, error: "invalid_to" }] }),
    };
  }
  // Simulate uncertain outcome (network/gateway 503) for numbers ending in 5555
  if (to.endsWith("5555") && !lost) {
    lost = true;
    return {
      status: 503,
      body: "gateway unavailable",
    };
  }
  return {
    status: 200,
    body: JSON.stringify({
      success: "100",
      total_price: 0.08,
      messages: [
        {
          // The provider never reuses an id, also after the server restarts.
          id: `sim-sms-${randomUUID()}`,
          parts: 1,
          price: 0.08,
          success: true,
        },
      ],
    }),
  };
};
