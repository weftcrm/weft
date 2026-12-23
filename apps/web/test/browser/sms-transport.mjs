// SPDX-License-Identifier: AGPL-3.0-only
// Preloaded only by the sealed browser fixture, never by the production server.
let counter = 0;
let lost = false;

globalThis.__weftSmsTransport = async function sendSms(req) {
  counter++;
  const payload = JSON.parse(req.body);
  const to = String(payload.to ?? "");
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
          id: `sim-sms-${counter}`,
          parts: 1,
          price: 0.08,
          success: true,
        },
      ],
    }),
  };
};
