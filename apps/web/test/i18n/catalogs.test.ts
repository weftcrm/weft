// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "vitest";
import { LOCALES, SOURCE_LOCALE } from "../../i18n/locale";
import en from "../../i18n/messages/en.json";
import it_ from "../../i18n/messages/it.json";
import { CATALOGS, PLACEHOLDER, translator } from "../../i18n/translate";

const placeholders = (text: string) =>
  [...text.matchAll(PLACEHOLDER)].map(([, name]) => name).sort();

describe("translation catalogs", () => {
  it("give Italian every English key and no other", () => {
    expect(Object.keys(it_).sort()).toEqual(Object.keys(en).sort());
  });

  it("have a catalog for every interface language, English being the source", () => {
    expect(Object.keys(CATALOGS).sort()).toEqual([...LOCALES].sort());
    expect(SOURCE_LOCALE).toBe("en");
    expect(CATALOGS.en).toBe(en);
  });

  it("hold only non-empty texts", () => {
    for (const locale of LOCALES) {
      for (const [key, text] of Object.entries(CATALOGS[locale])) {
        expect(typeof text === "string" && text.trim() !== "", `${locale}: ${key}`).toBe(true);
      }
      for (const key of ["contacts.error.file_company", "contacts.error.file_links"] as const) {
        expect(CATALOGS[locale][key], `${locale}: ${key}`).not.toMatch(/\d/);
      }
    }
  });

  it("keep the placeholders of the English source in every translation", () => {
    for (const locale of LOCALES) {
      for (const [key, text] of Object.entries(en)) {
        expect(placeholders(CATALOGS[locale][key as keyof typeof en]), `${locale}: ${key}`).toEqual(
          placeholders(text),
        );
      }
    }
  });

  it("fill placeholders with the values given, and leave a missing one visible", () => {
    const t = translator("it");
    expect(t("status.migrations.applied", { applied: 4, total: 4 })).toBe("4 su 4 applicati");
    expect(t("status.migrations.applied", { applied: 3 })).toBe("3 su {total} applicati");
    expect(translator("en")("status.migrations.applied", { applied: 4, total: 4 })).toBe(
      "4 of 4 applied",
    );
  });

  it("translate a key into each language", () => {
    expect(translator("en")("nav.settings")).toBe("Settings");
    expect(translator("it")("nav.settings")).toBe("Impostazioni");
  });
});
