// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n/actions";
import { fakeRequest, resetFakeRequest } from "../fake-request";

vi.mock("next/headers", () => import("../fake-request"));

const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
};

describe("switching the interface language", () => {
  beforeEach(() => resetFakeRequest());

  it("remembers the picked language in an HTTP-only cookie for a year", async () => {
    await setLocale(form({ locale: "it" }));
    expect(fakeRequest.setCookies).toEqual([
      {
        name: "weft_locale",
        value: "it",
        options: { path: "/", maxAge: 31_536_000, sameSite: "lax", httpOnly: true },
      },
    ]);
  });

  it("changes nothing for a value that is not a supported language", async () => {
    for (const locale of ["fr", "", "it; Path=/admin", "EN"]) await setLocale(form({ locale }));
    await setLocale(form({}));
    expect(fakeRequest.setCookies).toEqual([]);
  });
});
