// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { pinnedSmsTransport, resolveSmsTransport } from "../src/sms.ts";

it("ignores an ambient SMS transport unless the fixture is explicitly enabled", async () => {
  const fake = vi.fn();
  try {
    vi.stubGlobal("__weftSmsTransport", fake);
    vi.stubEnv("WEFT_SMS_TEST_TRANSPORT", undefined);
    expect(await resolveSmsTransport()).toBe(pinnedSmsTransport);
    vi.stubEnv("WEFT_SMS_TEST_TRANSPORT", "1");
    expect(await resolveSmsTransport()).toBe(fake);
    vi.stubGlobal("__weftSmsTransport", undefined);
    await expect(resolveSmsTransport()).rejects.toThrow("missing_fixture");
    expect(fake).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
