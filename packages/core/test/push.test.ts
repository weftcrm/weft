// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { generateVAPIDKeys } from "web-push";
import { pushEndpoint } from "../src/push.ts";
import { publicAddress, pushSettings } from "../src/push-worker.ts";

it("normalizes only HTTPS subscriptions on the three supported services", () => {
  for (const host of [
    "web.push.apple.com",
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
  ]) {
    expect(pushEndpoint(`https://${host.toUpperCase()}:443/device`)?.href).toBe(
      `https://${host}/device`,
    );
  }
  for (const url of [
    "http://web.push.apple.com/device",
    "https://web.push.apple.com:444/device",
    "https://web.push.apple.com.example.test/device",
    "https://a.web.push.apple.com/device",
    "https://user@web.push.apple.com/device",
    "https://@web.push.apple.com/device",
    "https://web.push.apple.com./device",
    "https://web.push.apple.com/device#other",
    "https://web.push.apple.com\\@example.test/device",
    "https://wns.windows.com/device",
    "https://example.test/device",
  ])
    expect(pushEndpoint(url)).toBeUndefined();
});

it("rejects special-purpose ranges and mapped or scoped IPv6", () => {
  for (const ip of [
    "::1",
    "::",
    "::ffff:808:808",
    "2001:db8::1",
    "2002::1",
    "3fff::1",
    "fe80::1%1",
    "192.0.2.1",
    "198.18.0.1",
    "224.0.0.1",
    "100.64.0.1",
    "0.0.0.0",
    "invalid",
  ])
    expect(publicAddress(ip)).toBe(false);
  expect(publicAddress("8.8.8.8")).toBe(true);
});

it("rejects mismatched installation keys without printing either", () => {
  const keys = generateVAPIDKeys();
  const env = {
    WEFT_BASE_URL: "https://weft.example.test",
    WEFT_VAPID_PUBLIC_KEY: keys.publicKey,
    WEFT_VAPID_PRIVATE_KEY: keys.privateKey,
  };
  expect(pushSettings(env)?.subject).toBe(env.WEFT_BASE_URL);
  expect(() =>
    pushSettings({ ...env, WEFT_VAPID_PRIVATE_KEY: generateVAPIDKeys().privateKey }),
  ).toThrow(/^Check WEFT_VAPID_PUBLIC_KEY, WEFT_VAPID_PRIVATE_KEY and WEFT_BASE_URL$/);
});
