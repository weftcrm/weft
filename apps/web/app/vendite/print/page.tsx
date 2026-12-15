// SPDX-License-Identifier: AGPL-3.0-only
import {
  PRINT_DETAILS_MAX,
  PRINT_TERMS_MAX,
  type PrintSettings,
  quoteWritesOpen,
  readPrintSettings,
} from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import type { PrintSettingsProblemCode } from "./actions";
import { PrintSettingsForm } from "./form";

export const dynamic = "force-dynamic";

const PROBLEMS: readonly PrintSettingsProblemCode[] = [
  "sales_off",
  "denied",
  "unavailable",
  "terms",
  "details",
  "terms_font",
  "details_font",
];

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("printSettings.title")} · Weft` };
}

export default async function PrintSettingsPage() {
  const t = await requestTranslator();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const ready = person !== undefined && pool !== undefined && companyId !== undefined;
  const saved: PrintSettings | null = ready
    ? await readPrintSettings(pool, companyId, person)
    : null;
  const writable = ready && saved !== null ? await quoteWritesOpen(pool, companyId, person) : false;
  const back = (
    <a className="back" href="/vendite">
      <Icon name="arrow-left" size={15} />
      {t("catalog.back")}
    </a>
  );
  if (!ready || saved === null) {
    return (
      <Room
        variant="editor"
        title={t("printSettings.title")}
        intro={t("printSettings.intro")}
        before={back}
      >
        <p className="form__error" role="status">
          {t(ready ? "printSettings.notice.denied" : "printSettings.notice.unavailable")}
        </p>
      </Room>
    );
  }
  const problems = Object.fromEntries(
    PROBLEMS.map((problem) => [
      problem,
      t(`printSettings.notice.${problem}`, { characters: "{characters}" }),
    ]),
  ) as Record<PrintSettingsProblemCode, string>;
  return (
    <Room
      variant="editor"
      title={t("printSettings.title")}
      intro={t("printSettings.intro")}
      before={back}
    >
      {writable ? null : (
        <p className="form__notice" data-print-settings="read-only">
          {t("quotes.readOnly")}
        </p>
      )}
      <PrintSettingsForm
        texts={{
          details: t("printSettings.details"),
          detailsHint: t("printSettings.details.hint"),
          terms: t("printSettings.terms"),
          termsHint: t("printSettings.terms.hint"),
          reprint: t("printSettings.reprint"),
          save: t("printSettings.save"),
          saved: t("printSettings.notice.saved"),
          notSaved: t("printSettings.notice.notSaved"),
          problems,
        }}
        saved={{ terms: saved.terms, companyDetails: saved.companyDetails }}
        limits={{ terms: PRINT_TERMS_MAX, details: PRINT_DETAILS_MAX }}
        writable={writable}
      />
    </Room>
  );
}
