// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { BLOCK_COMPONENTS, MODEL_FORMATS, MODEL_LIMITS, UI_KIT_NAME } from "./index";

describe("@weft/plugin-ui", () => {
  it("exposes its package name", () => {
    expect(UI_KIT_NAME).toBe("@weft/plugin-ui");
  });

  it("offers the declared building blocks", () => {
    expect(BLOCK_COMPONENTS).toEqual(["button", "list", "field", "model"]);
    expect(MODEL_FORMATS).toEqual(["glb", "obj", "ply", "stl"]);
    expect(MODEL_LIMITS.maxBytes).toBe(8_388_608);
  });
});
