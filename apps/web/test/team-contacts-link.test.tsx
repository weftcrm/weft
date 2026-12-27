// SPDX-License-Identifier: AGPL-3.0-only
import type { Bundle } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TeamSection } from "../app/settings/team";
import { translator } from "../i18n/translate";

const MARCO = "00000000-0000-4000-8000-000000000001";
const GIULIA = "00000000-0000-4000-8000-000000000002";
const MILANO = "00000000-0000-4000-8000-000000000010";

const giveBundles: Bundle[] = [
  { resource: "contact", operation: "update", fields: ["assignee", "status"], scope: "all" },
];

type Team = Parameters<typeof TeamSection>[0]["team"];

function teamWith(bundles: Bundle[]): Team {
  return {
    bundles,
    members: [
      {
        id: MARCO,
        name: "Marco",
        email: "marco@example.test",
        roleIds: [],
        siteIds: [MILANO],
        hidden: [],
      },
      {
        id: GIULIA,
        name: "Giulia",
        email: "giulia@example.test",
        roleIds: [],
        siteIds: [MILANO],
        hidden: [],
      },
    ],
    sites: [{ id: MILANO, name: "Milano" }],
    roles: [],
    access: [],
    requirements: [],
    templates: [],
    hours: [],
    keys: [],
  };
}

describe("TeamSection group hand-over link", () => {
  it("shows the own-row and colleague links in English and Italian when canGive holds", () => {
    for (const [locale, selfLabel, otherLabel] of [
      ["en", "Give your contacts to colleagues", "Give their contacts to a colleague"],
      ["it", "Passa i tuoi contatti ai colleghi", "Assegna i suoi contatti"],
    ] as const) {
      const html = renderToStaticMarkup(
        <TeamSection
          t={translator(locale)}
          me={MARCO}
          team={teamWith(giveBundles)}
          locale={locale}
          done={undefined}
          error={undefined}
        />,
      );
      expect(html).toContain(`href="/contacts?person=${MARCO}"`);
      expect(html).toContain(selfLabel);
      expect(html).toContain(`href="/contacts?person=${GIULIA}"`);
      expect(html).toContain(otherLabel);
    }
  });

  it("hides the link on both rows without the site/company assignee and status grants", () => {
    const ownOnly: Bundle[] = [
      { resource: "contact", operation: "update", fields: ["assignee", "status"], scope: "own" },
    ];
    const noStatus: Bundle[] = [
      { resource: "contact", operation: "update", fields: ["assignee"], scope: "site" },
    ];
    for (const bundles of [ownOnly, noStatus]) {
      const html = renderToStaticMarkup(
        <TeamSection
          t={translator("en")}
          me={MARCO}
          team={teamWith(bundles)}
          locale="en"
          done={undefined}
          error={undefined}
        />,
      );
      expect(html).not.toContain("/contacts?person=");
    }
  });
});
