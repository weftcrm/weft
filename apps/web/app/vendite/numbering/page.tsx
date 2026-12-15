// SPDX-License-Identifier: AGPL-3.0-only
import {
  formatNumber,
  quoteWritesOpen,
  readNumbering,
  type SavedNumbering,
  type Series,
  type SeriesKind,
} from "@weft/core";
import type { Metadata } from "next";
import { requestTranslator } from "../../../i18n/request";
import type { MessageKey, Translate } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Input } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { viewer } from "../../contacts/read";
import { changeNumberingAction } from "./actions";

export const dynamic = "force-dynamic";

const PROBLEMS = [
  "prefix_empty",
  "prefix_invalid",
  "prefix_same",
  "template_invalid",
  "template_prefix",
  "template_seq",
  "template_year",
  "number_repeat",
] as const;
const CODES = ["saved", "sales_off", "denied", "unavailable", ...PROBLEMS] as const;
const TOKENS = [
  ["{prefix}", "numbering.token.prefix"],
  ["{year}", "numbering.token.year"],
  ["{seq}", "numbering.token.seq"],
  ["{seq:4}", "numbering.token.seqN"],
] as const satisfies readonly (readonly [string, MessageKey])[];

type Code = (typeof CODES)[number];

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function notice(value: string | undefined): Code | undefined {
  return CODES.find((code) => code === value);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("numbering.title")} · Weft` };
}

/** An example of the next number, or nothing while the typed format is refused. */
function example(series: Omit<Series, "kind">, year: number): string | null {
  try {
    return formatNumber(series, year, 1);
  } catch {
    return null;
  }
}

function SeriesFields({
  t,
  kind,
  series,
  year,
  disabled,
}: {
  t: Translate;
  kind: SeriesKind;
  series: Omit<Series, "kind">;
  year: number;
  disabled: boolean;
}) {
  const sample = example(series, year);
  return (
    <fieldset className="field numbering__series" data-series={kind} disabled={disabled}>
      <legend className="field__label">{t(`numbering.${kind}.legend`)}</legend>
      <Input
        name={`${kind}Prefix`}
        label={t("numbering.prefix")}
        autoComplete="off"
        maxLength={16}
        defaultValue={series.prefix}
      />
      <Input
        name={`${kind}Template`}
        label={t("numbering.template")}
        autoComplete="off"
        maxLength={60}
        defaultValue={series.template}
      />
      {sample ? (
        <p className="field__hint" data-numbering-example={kind}>
          {t("numbering.example")} <strong className="quote-number">{sample}</strong>
        </p>
      ) : null}
    </fieldset>
  );
}

export default async function NumberingPage({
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
  const saved: SavedNumbering | null = ready ? await readNumbering(pool, companyId, person) : null;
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
        title={t("numbering.title")}
        intro={t("numbering.intro")}
        before={back}
      >
        <p className="form__error" role="status">
          {t(ready ? "numbering.notice.denied" : "numbering.notice.unavailable")}
        </p>
      </Room>
    );
  }
  // After a refusal the form shows what was typed, not what is saved.
  const refused = code !== undefined && (PROBLEMS as readonly string[]).includes(code);
  const typed = (name: string, fallback: string) =>
    refused ? (one(query?.[name]) ?? "") : fallback;
  const quote = {
    prefix: typed("quotePrefix", saved.quote.prefix),
    template: typed("quoteTemplate", saved.quote.template),
  };
  const order = {
    prefix: typed("orderPrefix", saved.order.prefix),
    template: typed("orderTemplate", saved.order.template),
  };
  // The company-local year, as the database numbers in.
  const year = saved.year;
  const key: MessageKey | undefined = code ? `numbering.notice.${code}` : undefined;
  return (
    <Room variant="editor" title={t("numbering.title")} intro={t("numbering.intro")} before={back}>
      {key ? (
        <p className={code === "saved" ? "form__notice" : "form__error"} role="status">
          {t(key)}
        </p>
      ) : null}
      {writable ? null : (
        <p className="form__notice" data-numbering="read-only">
          {t("quotes.readOnly")}
        </p>
      )}
      <form className="form" action={changeNumberingAction}>
        <SeriesFields t={t} kind="quote" series={quote} year={year} disabled={!writable} />
        <SeriesFields t={t} kind="order" series={order} year={year} disabled={!writable} />
        <section className="room__text numbering__help">
          <p>{t("numbering.tokens")}</p>
          <ul>
            {TOKENS.map(([token, label]) => (
              <li key={token}>
                <code>{token}</code> {t(label)}
              </li>
            ))}
          </ul>
          <p>{t("numbering.rules")}</p>
        </section>
        {writable ? <Submit label={t("numbering.save")} primary /> : null}
      </form>
    </Room>
  );
}
