// SPDX-License-Identifier: AGPL-3.0-only
import {
  CONTACT_STATUS_COLOURS,
  type Deal,
  type DealStage,
  isContactStatusColour,
} from "@weft/core";
import type { Translate } from "../../../i18n/translate";
import { badgeClass } from "../../../lib/contact-statuses";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import {
  createDealStageAction,
  moveDealAction,
  moveDealStageAction,
  renameDealStageAction,
} from "./actions";
import { DealBoard } from "./board";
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

function DealCard({
  t,
  deal,
  stages,
  view,
  filter,
  current,
  wonStageId,
  drag,
}: {
  t: Translate;
  deal: Deal;
  stages: readonly DealStage[];
  view: "board" | "list";
  filter: string;
  current: boolean;
  wonStageId: string | undefined;
  drag: boolean;
}) {
  const stage = stages.find((item) => item.id === deal.stageId);
  const options = stages.map((item) => ({
    value: item.id,
    label: dealStageOption(t, item, stages),
  }));
  return (
    <article
      className={current ? "deal-card deal-card--current" : "deal-card"}
      data-deal={deal.id}
      data-row=""
      tabIndex={-1}
      draggable={drag}
    >
      <a className="deal-card__title" href={`/contacts/${deal.contactId}`}>
        {deal.title}
      </a>
      <p className="deal-card__meta">
        {deal.contactName}
        {stage ? (
          <>
            {" "}
            <span className={badgeClass(stage.colour)}>{dealStageName(t, stage)}</span>
          </>
        ) : null}
      </p>
      <form
        id={`deal-move-${deal.id}`}
        className="deal-card__move"
        action={moveDealAction}
        data-quick-submit=""
      >
        <BackFields view={view} filter={filter} />
        <input type="hidden" name="deal" value={deal.id} />
        <Select
          name="stage"
          label={t("deals.stage")}
          options={options}
          defaultValue={deal.stageId}
        />
        <Submit label={t("deals.move")} />
      </form>
      {wonStageId === undefined ? null : (
        <form action={moveDealAction}>
          <BackFields view={view} filter={filter} />
          <input type="hidden" name="deal" value={deal.id} />
          <input type="hidden" name="stage" value={wonStageId} />
          <Submit label={t("deals.won")} primary />
        </form>
      )}
    </article>
  );
}

export function DealViews({
  t,
  deals,
  stages,
  view,
  filter,
  currentId,
}: {
  t: Translate;
  deals: readonly Deal[];
  stages: readonly DealStage[];
  view: "board" | "list";
  filter: string;
  currentId: string | undefined;
}) {
  const tops = stages.filter((stage) => stage.parentId === null);
  const wonStageId = tops.find((stage) => stage.type === "won")?.id;
  const card = (deal: Deal, drag: boolean) => (
    <DealCard
      key={deal.id}
      t={t}
      deal={deal}
      stages={stages}
      view={view}
      filter={filter}
      current={deal.id === currentId}
      wonStageId={wonStageId}
      drag={drag}
    />
  );
  if (view === "list") {
    return (
      <ul className="deal-list" data-rows="">
        {deals.map((deal) => (
          <li key={deal.id}>{card(deal, false)}</li>
        ))}
      </ul>
    );
  }
  return (
    <DealBoard>
      {tops.map((stage) => {
        const cards = deals.filter((deal) => dealColumnId(deal.stageId, stages) === stage.id);
        return (
          <section key={stage.id} className="deal-column" data-stage={stage.id}>
            <h2 className="deal-column__title">
              <span className={badgeClass(stage.colour)}>{dealStageName(t, stage)}</span>
              <span>{cards.length}</span>
            </h2>
            {cards.map((deal) => card(deal, true))}
          </section>
        );
      })}
    </DealBoard>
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
  return (
    <details className="deal-stages" open={open}>
      <summary>{t("deals.stages.manage")}</summary>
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
        <Submit label={t("deals.stage.add")} primary />
      </form>
      <ul className="deal-stage-list">
        {stages.map((stage) => (
          <li key={stage.id} className="deal-stage-row">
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
          </li>
        ))}
      </ul>
    </details>
  );
}
