// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { BLOCK_COMPONENTS, UI_KIT_NAME } from "./index";

describe("@weft/plugin-ui", () => {
  it("exposes its package name", () => {
    expect(UI_KIT_NAME).toBe("@weft/plugin-ui");
  });

  it("offers exactly the first three building blocks", () => {
    expect(BLOCK_COMPONENTS).toEqual(["button", "list", "field"]);
  });
});
