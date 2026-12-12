// SPDX-License-Identifier: MIT

import * as sdk from "@weft/plugin-sdk";
import { createTestHarness } from "@weft/plugin-sdk/testing";
import { describe, expect, it } from "vitest";

describe("@weft/plugin-sdk", () => {
  it("exposes its package name", () => {
    expect(sdk.SDK_NAME).toBe("@weft/plugin-sdk");
  });
  it("exports the fake core only from the testing subpath", () => {
    expect(sdk).not.toHaveProperty("createTestHarness");
    expect(typeof sdk.createPluginClient).toBe("function");
    expect(typeof createTestHarness).toBe("function");
  });
});
