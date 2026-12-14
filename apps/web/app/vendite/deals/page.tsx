// SPDX-License-Identifier: AGPL-3.0-only
import type { Metadata } from "next";
import { requestLocale, requestTranslator } from "../../../i18n/request";
import type { MessageKey } from "../../../i18n/translate";
import { instanceCompanyId } from "../../../lib/company";
import { businessPool } from "../../../lib/database";
import { historyFor } from "../../../lib/history";
import { Icon } from "../../../ui/icon";
import { Input } from "../../../ui/input";
import { Room } from "../../../ui/room";
import { Submit } from "../../../ui/submit";
import { viewer } from "../../contacts/read";
import { HistorySection } from "../../history/section";
import { createDealAction } from "./actions";
import { dealBoardWhenReady } from "./available";
import { DealViews, StageEditor } from "./view";

export const dynamic = "force-dynamic";

const CODES = ["created", "moved", "won", "invalid", "denied", "unavailable"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function one(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function notice(value: string | undefined): (typeof CODES)[number] | undefined {
  return CODES.find((code) => code === value);
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await requestTranslator();
  return { title: `${t("deals.title")} · Weft` };
}

export default async function DealsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const locale = await requestLocale();
  const t = await requestTranslator();
  const person = await viewer();
  const pool = businessPool();
  const companyId = instanceCompanyId();
  const query = await searchParams;
  const code = notice(one(query?.code));
  const view = one(query?.view) === "list" ? "list" : "board";
  const askedContact = one(query?.contact);
  const filter = askedContact !== undefined && UUID.test(askedContact) ? askedContact : "";
  const askedDeal = one(query?.deal);
  const currentId = askedDeal !== undefined && UUID.test(askedDeal) ? askedDeal : undefined;
  const ready = person !== undefined && pool !== undefined && companyId !== undefined;
  const askedStage = one(query?.stage);
  const stageId = askedStage !== undefined && UUID.test(askedStage) ? askedStage : undefined;
  const stageFocus = one(query?.stages) === "1" && stageId !== undefined;
  const board = ready
    ? await dealBoardWhenReady(pool, companyId, person, filter === "" ? null : filter)
    : { deals: [], stages: [], canManage: false, canCreate: false, canRead: false };
  if (board === null) {
    return (
      <Room
        variant="editor"
        title={t("deals.title")}
        intro={t("deals.intro")}
        before={
          <a className="back" href="/vendite">
            <Icon name="arrow-left" size={15} />
            {t("catalog.back")}
          </a>
        }
      >
        <p className="form__error" role="status">
          {t("deals.notice.unavailable")}
        </p>
      </Room>
    );
  }
  if (ready && !board.canRead) {
    return (
      <Room
        variant="editor"
        title={t("deals.title")}
        intro={t("deals.intro")}
        before={
          <a className="back" href="/vendite">
            <Icon name="arrow-left" size={15} />
            {t("catalog.back")}
          </a>
        }
      >
        <p className="form__error" role="status">
          {t("deals.unread")}
        </p>
      </Room>
    );
  }
  const { deals, stages, canManage, canCreate } = board;
  const history =
    ready && currentId !== undefined && !stageFocus
      ? await historyFor(person, "deal", currentId, undefined)
      : null;
  const stageHistory =
    ready && stageFocus && stageId !== undefined
      ? await historyFor(person, "deal_stage", stageId, undefined)
      : null;
  const key: MessageKey | undefined = code ? `deals.notice.${code}` : undefined;
  const listHref =
    filter === "" ? "/vendite/deals?view=list" : `/vendite/deals?view=list&contact=${filter}`;
  const boardHref = filter === "" ? "/vendite/deals" : `/vendite/deals?contact=${filter}`;
  const bad = code === "invalid" || code === "denied" || code === "unavailable";
  return (
    <Room
      variant="editor"
      title={t("deals.title")}
      intro={t("deals.intro")}
      before={
        <a className="back" href="/vendite">
          <Icon name="arrow-left" size={15} />
          {t("catalog.back")}
        </a>
      }
    >
      {key ? (
        <p className={bad ? "form__error" : "form__notice"} role="status">
          {t(key)}
        </p>
      ) : null}
      <nav aria-label={t("deals.title")}>
        <ul className="contacts__views">
          <li>
            <a href={boardHref} aria-current={view === "board" ? "page" : undefined}>
              {t("deals.board")}
            </a>
          </li>
          <li>
            <a href={listHref} aria-current={view === "list" ? "page" : undefined}>
              {t("deals.list")}
            </a>
          </li>
        </ul>
      </nav>
      {deals.length === 0 ? <p className="room__text">{t("deals.empty")}</p> : null}
      <DealViews
        t={t}
        locale={locale}
        deals={deals}
        stages={stages}
        view={view}
        filter={filter}
        currentId={currentId}
      />
      {filter === "" ? <p className="deal-footnote">{t("deals.addFromContact")}</p> : null}
      {filter !== "" && canCreate ? (
        <form className="form" action={createDealAction} data-quick-submit="">
          <input type="hidden" name="from" value="board" />
          <input type="hidden" name="view" value={view} />
          <input type="hidden" name="filter" value={filter} />
          <input type="hidden" name="contact" value={filter} />
          <Input name="title" label={t("deals.titleField")} autoComplete="off" maxLength={80} />
          <Submit label={t("deals.create")} primary />
        </form>
      ) : null}
      {canManage ? (
        <StageEditor
          t={t}
          stages={stages}
          view={view}
          filter={filter}
          open={one(query?.stages) === "1"}
        />
      ) : null}
      {stageHistory && stageId ? (
        <HistorySection
          t={t}
          locale={locale}
          kind="deal_stage"
          id={stageId}
          history={stageHistory}
          answer={one(query?.historyAnswer)}
        />
      ) : null}
      {history && currentId ? (
        <HistorySection
          t={t}
          locale={locale}
          kind="deal"
          id={currentId}
          history={history}
          answer={one(query?.historyAnswer)}
        />
      ) : null}
    </Room>
  );
}
