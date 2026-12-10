// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { isLocale, preferredLanguages, resolveLocale } from "../../i18n/locale";

describe("interface language of a request", () => {
  it("uses the language picked in Settings first", () => {
    expect(resolveLocale({ cookie: "it", acceptLanguage: "en" })).toBe("it");
    expect(resolveLocale({ cookie: "en", acceptLanguage: "it" })).toBe("en");
  });

  it("ignores a cookie that holds no supported language", () => {
    expect(resolveLocale({ cookie: "fr", acceptLanguage: "it" })).toBe("it");
    expect(resolveLocale({ cookie: "IT" })).toBe("en");
  });

  it("otherwise uses the browser's best supported language", () => {
    expect(resolveLocale({ acceptLanguage: "it-IT,it;q=0.9,en;q=0.8" })).toBe("it");
    expect(resolveLocale({ acceptLanguage: "de-CH, fr;q=0.9, it;q=0.7, en;q=0.5" })).toBe("it");
    expect(resolveLocale({ acceptLanguage: "en;q=0.5, it;q=0.6" })).toBe("it");
    expect(resolveLocale({ acceptLanguage: "IT" })).toBe("it");
  });

  it("falls back to English, the source language", () => {
    expect(resolveLocale({})).toBe("en");
    expect(resolveLocale({ acceptLanguage: null })).toBe("en");
    expect(resolveLocale({ acceptLanguage: "de, fr;q=0.5, *;q=0.1" })).toBe("en");
    expect(resolveLocale({ acceptLanguage: "it;q=0" })).toBe("en");
    expect(resolveLocale({ acceptLanguage: "it;q=2, it;q=abc, i t" })).toBe("en");
  });

  it("orders the browser's languages by weight, keeping the order of equal weights", () => {
    expect(preferredLanguages("fr;q=0.5, en-GB, de;q=0.5, it;q=1.0")).toEqual([
      "en-gb",
      "it",
      "fr",
      "de",
    ]);
    expect(preferredLanguages("")).toEqual([]);
  });

  it("knows only English and Italian", () => {
    expect(["en", "it", "fr", "", undefined, 1].map(isLocale)).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });
});
