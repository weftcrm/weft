// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from "vitest";
import { ActionDeniedError, CORE_ACTIONS, customFieldAccess } from "../src/index.ts";

it("binds custom field access to distinct strict grants and inverses", () => {
  expect(customFieldAccess("team")).toBe("team");
  expect(customFieldAccess("owner")).toBe("owner");
  for (const value of ["all", "private_custom_fields", "__proto__", null]) {
    expect(() => customFieldAccess(value)).toThrow(ActionDeniedError);
  }
  for (const [verb, field] of [
    ["custom_value_changed", "custom_fields"],
    ["private_custom_value_changed", "private_custom_fields"],
  ]) {
    const ref = `core.contact.${verb}@1`;
    const action = CORE_ACTIONS.find((entry) => entry.ref === ref);
    expect(action?.allow).toEqual({
      system: field === "custom_fields" ? ["automation"] : [],
      grant: { resource: "contact", operation: "update", fields: [field] },
    });
    expect(action?.undo).toEqual({ kind: "inverse", action: ref });
  }
});
