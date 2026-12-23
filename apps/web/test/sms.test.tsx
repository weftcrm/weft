// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { renderSmsSettings } from "../app/settings/sms";

it("shows a visible 30-second cooldown only to owners and never offers staff code actions", () => {
  const view = {
    owner: true,
    configured: false,
    settings: null,
    spentTodayCents: 0,
    templates: [],
    sites: [{ id: "site", name: "Site" }],
    deliveries: [],
  };
  for (const locale of ["it", "en"] as const) {
    const owner = renderToStaticMarkup(renderSmsSettings(view, locale));
    expect(owner).toMatch(
      /<input[^>]*type="number"[^>]*min="0"[^>]*max="3600"[^>]*name="cooldown"[^>]*value="30"/,
    );
    const staff = renderToStaticMarkup(
      renderSmsSettings({ ...view, owner: false, configured: true }, locale),
    );
    expect(staff).not.toContain("<form");
    expect(owner + staff).not.toMatch(/name="(targetRef|code)"|value="(send|verify|resend)"/);
  }
});
