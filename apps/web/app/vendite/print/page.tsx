// SPDX-License-Identifier: AGPL-3.0-only
import {
  loadPrintFonts,
  PRINT_DETAILS_MAX,
  PRINT_TERMS_MAX,
  type PrintSettings,
  printCoverage,
  quoteWritesOpen,
  readPrintSettings,
} from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { TextArea } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { viewer } from "../../contacts/read";
import { changePrintSettingsAction } from "./actions";

export const dynamic = "force-dynamic";

const CODES = [
  "saved",
  "sales_off",
  "denied",
  "unavailable",
  "terms",
  "details",
  "terms_font",
  "details_font",
] as const;

type Code = (typeof CODES)[number];

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function notice(value: string | undefined): Code | undefined {
  return CODES.find((code) => code === value);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("printSettings.title")} · Weft` };
}

export default async function PrintSettingsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await requestTranslator();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const query = await searchParams;
  const code = notice(one(query?.code));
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
  const key: MessageKey | undefined = code ? `printSettings.notice.${code}` : undefined;
  // Only characters the PDF font cannot print are shown back, whatever the
  // address holds: the refused box itself is not kept.
  const characters =
    code === "terms_font" || code === "details_font"
      ? printCoverage(await loadPrintFonts())(one(query?.chars) ?? "")
          .slice(0, 20)
          .join(" ")
      : "";
  return (
    <Room
      variant="editor"
      title={t("printSettings.title")}
      intro={t("printSettings.intro")}
      before={back}
    >
      {key ? (
        <p className={code === "saved" ? "form__notice" : "form__error"} role="status">
          {t(key, { characters })}
        </p>
      ) : null}
      {writable ? null : (
        <p className="form__notice" data-print-settings="read-only">
          {t("quotes.readOnly")}
        </p>
      )}
      <form className="form" action={changePrintSettingsAction}>
        <TextArea
          name="companyDetails"
          label={t("printSettings.details")}
          hint={t("printSettings.details.hint")}
          maxLength={PRINT_DETAILS_MAX}
          defaultValue={saved.companyDetails}
          required={false}
          disabled={!writable}
          rows={4}
        />
        <TextArea
          name="terms"
          label={t("printSettings.terms")}
          hint={t("printSettings.terms.hint")}
          maxLength={PRINT_TERMS_MAX}
          defaultValue={saved.terms}
          required={false}
          disabled={!writable}
          rows={8}
        />
        <p className="room__text">{t("printSettings.reprint")}</p>
        {writable ? <Submit label={t("printSettings.save")} primary /> : null}
      </form>
    </Room>
  );
}
