// SPDX-License-Identifier: AGPL-3.0-only
import {
  CONTACT_STATUS_COLOURS,
  type Deal,
  type DealStage,
  isContactStatusColour,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { badgeClass } from "../../../lib/contact-statuses";
import { Avatar } from "../../../ui/avatar";
import { Icon } from "../../../ui/icon";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import {
  createDealStageAction,
  moveDealAction,
  moveDealStageAction,
  renameDealStageAction,
} from "./actions";
import { DealBoard, DealRegion } from "./board";
import { dealColumnId, dealStageName, dealStageOption } from "./names";

const TYPES = ["in_progress", "won", "lost"] as const;

function BackFields({
  view,
  filter,
  stages = false,
}: {
  view: "board" | "list";
  filter: string;
  stages?: boolean;
}) {
  return (
    <>
      <input type="hidden" name="from" value="board" />
      <input type="hidden" name="view" value={view} />
      <input type="hidden" name="filter" value={filter} />
      {stages ? <input type="hidden" name="stages" value="1" /> : null}
    </>
  );
}

function MoveForm({
  t,
  deal,
  stages,
  view,
  filter,
}: {
  t: Translate;
  deal: Deal;
  stages: readonly DealStage[];
  view: "board" | "list";
  filter: string;
}) {
  if (!deal.canMove) return null;
  return (
    <form
      id={`deal-move-${deal.id}`}
      className="deal-move"
      action={moveDealAction}
      data-quick-submit=""
    >
      <BackFields view={view} filter={filter} />
      <input type="hidden" name="deal" value={deal.id} />
      <select
        className="field__input"
        name="stage"
        aria-label={t("deals.stage")}
        defaultValue={deal.stageId}
      >
        {stages.map((item) => (
          <option key={item.id} value={item.id}>
            {dealStageOption(t, item, stages)}
          </option>
        ))}
      </select>
      <Submit label={t("deals.move")} />
    </form>
  );
}

function WonForm({
  t,
  deal,
  stages,
  view,
  filter,
  wonStageId,
}: {
  t: Translate;
  deal: Deal;
  stages: readonly DealStage[];
  view: "board" | "list";
  filter: string;
  wonStageId: string | undefined;
}) {
  const stage = stages.find((item) => item.id === deal.stageId);
  if (!deal.canMove || stage?.type !== "in_progress" || wonStageId === undefined) return null;
  return (
    <form className="deal-won" action={moveDealAction}>
      <BackFields view={view} filter={filter} />
      <input type="hidden" name="deal" value={deal.id} />
      <input type="hidden" name="stage" value={wonStageId} />
      <Submit label={t("deals.won")} />
    </form>
  );
}

function DealCard({
  t,
  deal,
  stages,
  view,
  filter,
  current,
  wonStageId,
}: {
  t: Translate;
  deal: Deal;
  stages: readonly DealStage[];
  view: "board" | "list";
  filter: string;
  current: boolean;
  wonStageId: string | undefined;
}) {
  const stage = stages.find((item) => item.id === deal.stageId);
  const cancelled =
    stage?.type === "won" && deal.orderCancelled ? (
      <span className={badgeClass("gray")}>{t("quotes.status.orderCancelled")}</span>
    ) : null;
  return (
    <article
      className={current ? "deal-card deal-card--current" : "deal-card"}
      data-deal={deal.id}
      data-current={current || undefined}
      data-column={dealColumnId(deal.stageId, stages)}
      draggable={deal.canMove}
    >
      <div className="deal-card__heading">
        <a data-row="" className="deal-card__title" href={`/contacts/${deal.contactId}`}>
          {deal.title}
        </a>
        {deal.canMove ? (
          <span className="deal-grip" aria-hidden="true">
            <Icon name="grip" />
          </span>
        ) : null}
      </div>
      <p className="deal-card__meta">
        <Avatar name={deal.contactName} />
        {deal.contactName}
      </p>
      {deal.canMove ? (
        <div className="deal-card__tools">
          <details>
            <summary
              aria-label={t("deals.from", {
                title: deal.title,
                stage: stage ? dealStageName(t, stage) : t("deals.stage.custom"),
              })}
              title={t("deals.change")}
            >
              <span className={badgeClass(stage?.colour ?? "gray")}>
                {stage ? dealStageName(t, stage) : t("deals.change")}
                <Icon name="chevron-down" size={14} />
              </span>
            </summary>
            <MoveForm t={t} deal={deal} stages={stages} view={view} filter={filter} />
          </details>
          {cancelled}
          <WonForm
            t={t}
            deal={deal}
            stages={stages}
            view={view}
            filter={filter}
            wonStageId={wonStageId}
          />
        </div>
      ) : stage && stage.parentId !== null ? (
        <span className={badgeClass(stage.colour)}>{dealStageName(t, stage)}</span>
      ) : null}
      {deal.canMove ? null : cancelled}
    </article>
  );
}

export function DealViews({
  t,
  locale,
  deals,
  stages,
  view,
  filter,
  currentId,
  moved = false,
}: {
  t: Translate;
  locale: string;
  deals: readonly Deal[];
  stages: readonly DealStage[];
  view: "board" | "list";
  filter: string;
  currentId: string | undefined;
  moved?: boolean;
}) {
  const tops = stages.filter((stage) => stage.parentId === null);
  const wonStageId = tops.find((stage) => stage.type === "won")?.id;
  const canMove = deals.some((deal) => deal.canMove);
  const current = deals.find((deal) => deal.id === currentId);
  const focusKey = moved && current ? `${current.id}/${current.stageId}` : null;
  const when = new Intl.DateTimeFormat(locale, { dateStyle: "medium" });
  if (view === "list") {
    return (
      <DealRegion focusKey={focusKey}>
        <div className="deal-listing">
          <table className="deal-table" data-rows="">
            <thead>
              <tr>
                <th>{t("deals.column.title")}</th>
                <th>{t("deals.column.contact")}</th>
                <th>{t("deals.column.stage")}</th>
                <th>{t("deals.column.when")}</th>
                {canMove ? <th className="deal-actions">{t("deals.change")}</th> : null}
              </tr>
            </thead>
            <tbody>
              {deals.map((deal) => {
                const stage = stages.find((item) => item.id === deal.stageId);
                return (
                  <tr
                    key={deal.id}
                    className={deal.id === currentId ? "is-selected" : undefined}
                    data-deal={deal.id}
                    data-current={deal.id === currentId || undefined}
                    data-column={dealColumnId(deal.stageId, stages)}
                  >
                    <td>
                      <a
                        className="deal-card__title"
                        data-row=""
                        href={`/contacts/${deal.contactId}`}
                      >
                        {deal.title}
                      </a>
                    </td>
                    <td>
                      <span className="deal-card__meta">
                        <Avatar name={deal.contactName} />
                        {deal.contactName}
                      </span>
                    </td>
                    <td>
                      {stage ? (
                        <span className={badgeClass(stage.colour)}>{dealStageName(t, stage)}</span>
                      ) : null}
                      {stage?.type === "won" && deal.orderCancelled ? (
                        <span className={badgeClass("gray")}>
                          {t("quotes.status.orderCancelled")}
                        </span>
                      ) : null}
                    </td>
                    <td>
                      <time dateTime={deal.createdAt}>{when.format(new Date(deal.createdAt))}</time>
                    </td>
                    {canMove ? (
                      <td className="deal-actions">
                        <div className="deal-actions__row">
                          <MoveForm t={t} deal={deal} stages={stages} view={view} filter={filter} />
                          <WonForm
                            t={t}
                            deal={deal}
                            stages={stages}
                            view={view}
                            filter={filter}
                            wonStageId={wonStageId}
                          />
                        </div>
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </DealRegion>
    );
  }
  return (
    <DealRegion focusKey={focusKey}>
      <DealBoard>
        {tops.map((stage) => {
          const cards = deals.filter((deal) => dealColumnId(deal.stageId, stages) === stage.id);
          return (
            <section key={stage.id} className="deal-column" data-stage={stage.id}>
              <h2 className="deal-column__title">
                <span className={badgeClass(stage.colour)}>{dealStageName(t, stage)}</span>
                <span className="deal-column__count">{cards.length}</span>
                {canMove ? (
                  <span className="deal-drop" aria-hidden="true">
                    {t("deals.drop")}
                  </span>
                ) : null}
              </h2>
              {cards.map((deal) => (
                <DealCard
                  key={deal.id}
                  t={t}
                  deal={deal}
                  stages={stages}
                  view={view}
                  filter={filter}
                  current={deal.id === currentId}
                  wonStageId={wonStageId}
                />
              ))}
            </section>
          );
        })}
      </DealBoard>
    </DealRegion>
  );
}

export function StageEditor({
  t,
  stages,
  view,
  filter,
  open,
}: {
  t: Translate;
  stages: readonly DealStage[];
  view: "board" | "list";
  filter: string;
  open: boolean;
}) {
  const tops = stages.filter((stage) => stage.parentId === null);
  const colours = CONTACT_STATUS_COLOURS.filter(isContactStatusColour).map((colour) => ({
    value: colour,
    label: t(`deals.colour.${colour}`),
  }));
  const viewPart = view === "list" ? "&view=list" : "";
  const filterPart = filter === "" ? "" : `&contact=${filter}`;
  return (
    <details className="deal-stages" open={open}>
      <summary>
        <Icon name="sliders" size={16} />
        {t("deals.stages.manage")}
      </summary>
      <form className="form" action={createDealStageAction}>
        <BackFields view={view} filter={filter} stages />
        <Input name="label" label={t("deals.stage.label")} autoComplete="off" maxLength={60} />
        <Select name="colour" label={t("deals.stage.colour")} options={colours} />
        <Select
          name="type"
          label={t("deals.stage.type")}
          options={TYPES.map((type) => ({ value: type, label: t(`deals.type.${type}`) }))}
        />
        <Select
          name="parent"
          label={t("deals.stage.parent")}
          required={false}
          options={[
            { value: "", label: t("deals.stage.none") },
            ...tops.map((stage) => ({ value: stage.id, label: dealStageName(t, stage) })),
          ]}
        />
        <Submit label={t("deals.stage.add")} />
      </form>
      <ul className="deal-stage-list">
        {stages.map((stage) => (
          <li key={stage.id} className="deal-stage-row">
            <div className="deal-stage-row__name">
              <span className={badgeClass(stage.colour)}>{dealStageOption(t, stage, stages)}</span>
              <span>{t(`deals.type.${stage.type}`)}</span>
            </div>
            <form className="form" action={renameDealStageAction}>
              <BackFields view={view} filter={filter} stages />
              <input type="hidden" name="stage" value={stage.id} />
              <Input
                name="label"
                label={t("deals.stage.label")}
                autoComplete="off"
                maxLength={60}
                required={false}
                defaultValue={stage.label ?? ""}
              />
              <Select
                name="colour"
                label={t("deals.stage.colour")}
                options={colours}
                defaultValue={stage.colour}
              />
              <Submit label={t("deals.stage.save")} />
            </form>
            <form action={moveDealStageAction}>
              <BackFields view={view} filter={filter} stages />
              <input type="hidden" name="stage" value={stage.id} />
              <input type="hidden" name="direction" value="up" />
              <Submit label={t("deals.stage.up")} />
            </form>
            <form action={moveDealStageAction}>
              <BackFields view={view} filter={filter} stages />
              <input type="hidden" name="stage" value={stage.id} />
              <input type="hidden" name="direction" value="down" />
              <Submit label={t("deals.stage.down")} />
            </form>
            <a href={`/vendite/deals?stages=1&stage=${stage.id}${viewPart}${filterPart}`}>
              <Icon name="history" size={15} />
              {t("history.heading")}
            </a>
          </li>
        ))}
      </ul>
    </details>
  );
}
