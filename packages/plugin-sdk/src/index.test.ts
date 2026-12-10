// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { SDK_NAME } from "./index";

describe("@weft/plugin-sdk", () => {
  it("exposes its package name", () => {
    expect(SDK_NAME).toBe("@weft/plugin-sdk");
  });
});
