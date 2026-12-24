// SPDX-License-Identifier: AGPL-3.0-only
import type { Bundle, Deal, DealStage } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SalesCloth } from "../app/vendite/cloth";
import { catalogControls } from "../app/vendite/controls";
import { DealViews } from "../app/vendite/deals/view";
import { translator } from "../i18n/translate";

describe("Sales illustration", () => {
  it("scopes every gradient and reflects the live state on the vertical threads", () => {
    const markup = renderToStaticMarkup(
      <>
        <SalesCloth ready />
        <SalesCloth ready={false} />
      </>,
    );
    const ids = [...markup.matchAll(/<linearGradient id="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(8);
    for (const id of ids) expect(markup).toContain(`url(#${id})`);
    expect(markup.match(/aria-hidden="true"/g)).toHaveLength(2);
    expect(markup).toContain('class="sales-cloth__weft" data-ready="true"');
    expect(markup).toContain('class="sales-cloth__weft" data-ready="false"');
  });
});

describe("catalog controls", () => {
  const read: Bundle = {
    resource: "catalog",
    operation: "read",
    fields: ["name", "currency", "vat_included", "amount", "regime"],
    scope: "all",
  };

  it("offers a reader the catalog without any editing controls", () => {
    expect(catalogControls([read])).toEqual({
      read: true,
      addProduct: false,
      importPrices: false,
      addList: false,
      setPrice: false,
      withdrawPrice: false,
      setRegime: false,
      install: false,
    });
    expect(catalogControls([]).read).toBe(false);
  });

  it("keeps price editing, tax selection and package installation separate", () => {
    const can = catalogControls([
      read,
      { ...read, operation: "create", fields: ["name", "currency", "vat_included"] },
      { ...read, operation: "update", fields: ["amount"] },
    ]);
    expect(can).toEqual({
      read: true,
      addProduct: true,
      importPrices: true,
      addList: true,
      setPrice: true,
      withdrawPrice: false,
      setRegime: false,
      install: false,
    });
    expect(catalogControls([{ ...read, operation: "update", fields: ["regime"] }]).setRegime).toBe(
      true,
    );
    expect(
      catalogControls([{ ...read, operation: "update", resource: "plugin", fields: ["lifecycle"] }])
        .install,
    ).toBe(true);
    const removes = catalogControls([{ ...read, operation: "delete", fields: ["amount"] }]);
    expect(removes).toMatchObject({ setPrice: false, withdrawPrice: true });
  });

  it("does not combine grants for different fields or treat a site as a company", () => {
    const create: Bundle = { ...read, operation: "create", fields: ["name"] };
    const can = catalogControls([
      read,
      create,
      { ...create, fields: ["currency", "vat_included"] },
      { ...create, scope: "site", fields: read.fields },
    ]);
    expect(can.addProduct).toBe(true);
    expect(can.addList).toBe(false);
  });
});

describe("the same deals on a board and in a list", () => {
  const top: DealStage = {
    id: "proposal",
    parentId: null,
    readyKey: "proposal",
    label: null,
    type: "in_progress",
    colour: "teal",
    position: 1,
  };
  const stages: DealStage[] = [
    top,
    { ...top, id: "check", parentId: "proposal", readyKey: null, label: "Review", position: 2 },
    { ...top, id: "won", readyKey: "won", type: "won", colour: "green", position: 3 },
  ];
  const deal: Deal = {
    id: "chair",
    contactId: "anna",
    contactName: "Anna",
    stageId: "check",
    title: "Beech chair",
    createdAt: "2026-03-01T10:00:00Z",
    canMove: false,
  };
  const render = (view: "board" | "list", deals: Deal[]) =>
    renderToStaticMarkup(
      <DealViews
        t={translator("en")}
        locale="en"
        deals={deals}
        stages={stages}
        view={view}
        filter=""
        currentId={undefined}
      />,
    );

  for (const view of ["board", "list"] as const) {
    it(`keeps the substage visible without a move form in a read-only ${view}`, () => {
      const html = render(view, [deal]);
      expect(html).toContain('data-column="proposal"');
      expect(html).toContain(">Review<");
      expect(html).toContain('href="/contacts/anna"');
      expect(html).not.toContain('draggable="true"');
      expect(html).not.toContain("deal-grip");
      expect(html).not.toContain("<form");
    });

    it(`offers one keyboard target per deal and a form only for movable deals in a ${view}`, () => {
      const html = render(view, [
        deal,
        { ...deal, id: "table", title: "Oak table", canMove: true },
      ]);
      expect(html.match(/data-row=""/g)).toHaveLength(2);
      expect(html.match(/<select/g)).toHaveLength(1);
      expect(html).toContain("Proposal / Review");
      expect(html).toContain('id="deal-move-table"');
      expect(html).not.toContain('id="deal-move-chair"');
      if (view === "board") expect(html.match(/draggable="true"/g)).toHaveLength(1);
    });
  }
});
