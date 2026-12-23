// SPDX-License-Identifier: AGPL-3.0-only
import {
  documentSettings,
  quoteWritesOpen,
  readShareSettings,
  SHARE_FIELDS_OFF,
  SHARE_FIELDS_ON,
  type ShareSettings,
} from "@weft/core";
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { Icon } from "../../../ui/icon";
import { Room } from "../../../ui/room";
import { viewer } from "../../contacts/read";
import { DocumentSettings } from "../documents";
import type { ShareSettingsProblemCode } from "./actions";
import { ShareSettingsForm } from "./form";

export const dynamic = "force-dynamic";

const PROBLEMS: readonly ShareSettingsProblemCode[] = [
  "sales_off",
  "denied",
  "unavailable",
  "invalid",
  "warning",
];

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("shareSettings.title")} · Weft` };
}

export default async function ShareSettingsPage() {
  const t = await requestTranslator();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const ready = person !== undefined && pool !== undefined && companyId !== undefined;
  const saved: ShareSettings | null = ready
    ? await readShareSettings(pool, companyId, person)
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
        title={t("shareSettings.title")}
        intro={t("shareSettings.intro")}
        before={back}
      >
        <p className="form__error" role="status">
          {t(ready ? "shareSettings.notice.denied" : "shareSettings.notice.unavailable")}
        </p>
      </Room>
    );
  }
  const problems = Object.fromEntries(
    PROBLEMS.map((problem) => [problem, t(`shareSettings.notice.${problem}`)]),
  ) as Record<ShareSettingsProblemCode, string>;
  const config = await documentSettings({ pool, companyId, actor: person }).catch(() => null);
  const on = Object.fromEntries(
    SHARE_FIELDS_ON.map((key) => [key, t(`shareSettings.field.${key}`)]),
  ) as Record<(typeof SHARE_FIELDS_ON)[number], string>;
  const off = Object.fromEntries(
    SHARE_FIELDS_OFF.map((key) => [key, t(`shareSettings.field.${key}`)]),
  ) as Record<(typeof SHARE_FIELDS_OFF)[number], string>;
  return (
    <Room
      variant="editor"
      title={t("shareSettings.title")}
      intro={t("shareSettings.intro")}
      before={back}
    >
      {writable ? null : (
        <p className="form__notice" data-share-settings="read-only">
          {t("quotes.readOnly")}
        </p>
      )}
      {config ? <DocumentSettings settings={config} it={(await requestLocale()) === "it"} /> : null}
      <ShareSettingsForm
        texts={{
          minutes: t("shareSettings.minutes"),
          minutesHint: t("shareSettings.minutes.hint"),
          opens: t("shareSettings.opens"),
          opensHint: t("shareSettings.opens.hint"),
          fields: t("shareSettings.fields"),
          warning: t("shareSettings.warning"),
          save: t("shareSettings.save"),
          saved: t("shareSettings.notice.saved"),
          notSaved: t("shareSettings.notice.notSaved"),
          on: SHARE_FIELDS_ON.map((key) => ({ key, label: on[key] })),
          off: SHARE_FIELDS_OFF.map((key) => ({ key, label: off[key] })),
          problems,
        }}
        saved={{
          minutes: Math.max(1, Math.round(saved.seconds / 60)),
          opens: saved.maxOpens,
          fields: saved.fields,
          warningAck: saved.warningAck,
        }}
        writable={writable}
      />
    </Room>
  );
}
