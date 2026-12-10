// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateMetadata } from "../app/layout";
import HomePage from "../app/page";
import { resetFakeRequest } from "./fake-request";

vi.mock("next/headers", () => import("./fake-request"));

describe("core app smoke test", () => {
  beforeEach(() => resetFakeRequest());

  it("renders the home page", async () => {
    const html = renderToStaticMarkup(await HomePage());
    expect(html).toContain('<h1 class="room__title">Welcome to Weft</h1>');
  });

  it("declares the site metadata", async () => {
    expect(await generateMetadata()).toEqual({
      title: "Weft",
      description: "Open source modular platform with AI at the center, launched as a CRM.",
    });
  });
});
