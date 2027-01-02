// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from "node:crypto";
import { automationRegister } from "@weft/core";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { requestLocale, requestTranslator } from "../../../../i18n/request";
import { historyContext } from "../../../../lib/history";
import { requirePerson } from "../../../../lib/visitor";
import { Icon } from "../../../../ui/icon";
import { Room } from "../../../../ui/room";
import { triggerLabel } from "../trigger-label";
import { choices } from "./actions";
import { Editor } from "./editor";
import "./composer.css";

export async function generateMetadata() {
  const t = await requestTranslator();
  return { title: `${t("automation.title")} · Weft` };
}

export default async function ComposerPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; done?: string }>;
}) {
  const { id, done } = await searchParams;
  const viewer = await requirePerson(await headers());
  const initial = await choices({ id });
  if (!initial || viewer.credential.kind !== "web") notFound();
  const key = createHmac("sha256", viewer.credential.session)
    .update(`automation-tab/${id ?? "new"}`)
    .digest("hex");
  const t = await requestTranslator();
  const locale = await requestLocale();
  const rule = initial.rule;
  // Fall back to the same safe sentence as the list. Never serialize
  // an unrepresentable payload into the browser.
  const context = rule && !initial.initial ? historyContext() : null;
  const summary = context
    ? (await automationRegister(context.pool, context.companyId, viewer)).find(
        (entry) => entry.id === id,
      )
    : undefined;
  const back = `/settings/automation${id ? `#rule-${id}` : ""}`;
  return (
    <Room
      variant="editor"
      title={rule?.name ?? t("composer.new")}
      intro={null}
      before={
        <a className="back" href={back}>
          <Icon name="arrow-left" size={15} />
          {t("automation.title")}
        </a>
      }
      titleAside={
        <span className="badge">
          {rule ? t(rule.paused ? "automation.paused" : "automation.active") : t("composer.draft")}
        </span>
      }
      actions={
        rule ? (
          <a className="button" href={back}>
            {t("composer.results")}
            <Icon name="arrow-right" size={15} />
          </a>
        ) : null
      }
    >
      {rule && (
        <p role="status" className="room__text">
          {done === "create" && rule.paused
            ? t("composer.saved")
            : done === "edit"
              ? t("composer.revised")
              : done === "activate" && !rule.paused
                ? t("composer.started")
                : null}
        </p>
      )}
      {rule && !initial.initial ? (
        <>
          {summary?.kind === "rule" && (
            <p className="room__text">
              {triggerLabel(summary.trigger, t)},{" "}
              <strong>{t(`automation.effect.${summary.effect}`)}</strong>.
            </p>
          )}
          <p className="form__notice">{t("composer.error.unsupported")}</p>
        </>
      ) : (
        <Editor key={key} storageKey={key} initial={initial} locale={locale} />
      )}
      {rule && (
        <details className="composer-history">
          <summary>{t("composer.history")}</summary>
          <ol>
            {rule.history.map((h) => (
              <li key={h.number}>
                {t("automation.version", { version: h.number })} ·{" "}
                {t(h.paused ? "automation.paused" : "automation.active")}
              </li>
            ))}
          </ol>
        </details>
      )}
    </Room>
  );
}
