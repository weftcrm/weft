// SPDX-License-Identifier: AGPL-3.0-only
// Settings > Channels: what each person sees there, and where its forms end.
import { bundlesOffer, opposeMail, setConversationChannelActive, whatsappManage } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import * as actions from "../app/settings/channels/actions";
import ChannelsPage from "../app/settings/channels/page";
import { channelNotice, inboxNotice } from "../lib/conversations";

const state = vi.hoisted(() => ({
  owner: false,
  manager: false,
  installed: true,
  publisher: "weft",
}));

vi.mock("next/headers", () => import("./fake-request"));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/log", () => ({ logEvent: () => undefined }));
vi.mock("../lib/auth", () => ({ isOwner: async () => state.owner }));
vi.mock("../lib/plugins-menu", () => ({
  readPluginMenuView: async () => (state.installed ? { publisher: state.publisher } : null),
}));
vi.mock("../app/contacts/read", () => ({ viewer: async () => ({ id: "person" }) }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => "person",
}));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  readBundles: vi.fn(async () => []),
  bundlesOffer: vi.fn(() => state.manager),
  listConversationChannels: async () => [
    { id: "1", kind: "email", lineKey: "mail_1", label: "Mail", active: true },
  ],
  listConversationTemplates: async () => [],
  listConversationSequences: async () => [
    {
      id: "sequence",
      slug: "visit",
      name: "Visit",
      channelKind: "simulated",
      lineKey: "sales",
      stepCount: 1,
    },
  ],
  listConversationEnrollments: async () => [],
  readConversationWaitRule: async () => ({ unansweredMinutes: 10, enabled: true }),
  mailboxSettings: async () => ({ pending: 2, failed: 0, boxes: [] }),
  webLines: async () => [],
  webReminders: async () => null,
  readTeam: async () => [{ id: "marco", name: "Marco" }],
  readSites: async () => [{ id: "site", name: "Site" }],
  opposeMail: vi.fn(),
  setConversationChannelActive: vi.fn(async () => true),
  whatsappManage: vi.fn(async () => ({
    lines: [],
    pending: 0,
    ignored: 0,
    oversize: 0,
    unprocessed: 0,
  })),
}));

beforeEach(() => {
  Object.assign(state, { owner: false, manager: false, installed: true, publisher: "weft" });
});

const page = async (notice?: string) =>
  renderToStaticMarkup(
    await ChannelsPage({ searchParams: Promise.resolve(notice ? { notice } : {}) }),
  );
const OWNER_ONLY = [
  "conversations-channels-list",
  "mail-config",
  "wa-new",
  "web-lines",
  "conversations-wait-rule-form",
  "conversations-sequence-form",
  "conversations-run-sequences",
];
const MANAGERS = ["conversations-template-form", "conversations-simulate-form", "mail-simulate"];
const EVERYBODY = ["conversations-templates-list", "conversations-enroll-form"];
const shown = (html: string) =>
  [...OWNER_ONLY, ...MANAGERS, ...EVERYBODY].filter((id) => html.includes(`data-testid="${id}"`));

it("shows each person the parts they may use", async () => {
  expect(shown(await page())).toEqual(EVERYBODY);
  state.manager = true;
  expect(shown(await page())).toEqual([...MANAGERS, ...EVERYBODY]);
  expect(bundlesOffer).toHaveBeenLastCalledWith([], "user", "read", ["roles"]);
  Object.assign(state, { owner: true, manager: false });
  expect(shown(await page())).toEqual([...OWNER_ONLY, ...MANAGERS, ...EVERYBODY]);
});

it("does not exist without Conversations, or for another plugin with its name", async () => {
  state.owner = true;
  for (const change of [{ installed: false }, { installed: true, publisher: "other" }]) {
    Object.assign(state, change);
    await expect(page()).rejects.toMatchObject({
      digest: expect.stringContaining("404"),
    });
  }
});

it("says only what it knows", async () => {
  expect(await page("line_saved")).toContain("Line saved.");
  expect(await page("<b>made up</b>")).not.toContain("conversations-notice");
  expect(channelNotice("sent")).toBeUndefined();
  expect(inboxNotice("line_saved")).toBeUndefined();
  expect(inboxNotice(["sent"])).toBeUndefined();
});

it("returns to the page of the channels, and sends only the operations of a line", async () => {
  const target = async (action: (form: FormData) => Promise<void>, fields: object) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    const error = await action(form).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    return String((error as { digest?: string })?.digest).split(";")[2];
  };
  const channel = { channelLine: "email:mail_1", active: "false" };
  expect(await target(actions.toggleChannelAction, channel)).toBe(
    "/settings/channels?notice=channel_updated",
  );
  expect(setConversationChannelActive).toHaveBeenCalledWith({}, "company", "person", {
    kind: "email",
    lineKey: "mail_1",
    active: false,
  });
  expect(
    await target(actions.mailboxSettingsAction, { operation: "oppose", sender: "a@example.test" }),
  ).toBe("/settings/channels?notice=mail_saved");
  expect(opposeMail).toHaveBeenCalledOnce();
  vi.mocked(whatsappManage).mockClear();
  for (const operation of ["claim", "assign", ""])
    expect(await target(actions.whatsappSettingsAction, { operation })).toBe(
      "/settings/channels?notice=error",
    );
  expect(whatsappManage).not.toHaveBeenCalled();
  expect(await target(actions.whatsappSettingsAction, { operation: "revoke", line: "202" })).toBe(
    "/settings/channels?notice=line_saved",
  );
  expect(whatsappManage).toHaveBeenCalledOnce();
});
