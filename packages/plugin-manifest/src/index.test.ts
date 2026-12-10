// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { MANIFEST_FORMAT_VERSION } from "./index";

describe("@weft/plugin-manifest", () => {
  it("exposes the manifest format version", () => {
    expect(MANIFEST_FORMAT_VERSION).toBe(2);
  });
});
