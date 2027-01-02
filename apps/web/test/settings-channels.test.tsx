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
  hold: null as string | null,
  installed: true,
  publisher: "weft",
  channels: [] as import("@weft/core").ConversationChannelRow[],
  enrollments: [] as object[],
}));
const line = (
  kind: "email" | "simulated" | "whatsapp_business" | "whatsapp_web",
  lineKey: string,
) => ({
  id: lineKey,
  kind,
  lineKey,
  label: lineKey,
  active: true,
});
const KEY = "0123456789abcdef0123456789abcdef";
const SIMULATED = [
  line("email", "default"),
  line("simulated", "sales"),
  line("simulated", "support"),
];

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
  listConversationChannels: async () => state.channels,
  listConversationTemplates: async () => [],
  listConversationSequences: async () =>
    ["sequence", "followup"].map((id) => ({
      id,
      slug: id,
      name: "Visit",
      channelKind: "simulated",
      lineKey: "sales",
      stepCount: 1,
      triggerKind: "manual",
      active: !state.hold,
      hold: state.hold,
    })),
  listConversationEnrollments: async () => state.enrollments,
  readConversationWaitRule: async () => ({ unansweredMinutes: 10, enabled: true }),
  mailboxSettings: async () => ({ pending: 2, failed: 0, boxes: [] }),
  webLines: async () => [],
  webReminders: async () => ({ lines: {}, sites: [] }),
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
  Object.assign(state, {
    owner: false,
    manager: false,
    hold: null,
    installed: true,
    publisher: "weft",
    channels: [...SIMULATED, line("email", `mail_${KEY}`)],
    enrollments: [],
  });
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

const SEQUENCES = [
  "conversations-sequence-form",
  "conversations-run-sequences",
  "conversations-enroll-form",
];

it("hides the sequences while no active line reaches real people", async () => {
  for (const owner of [true, false]) {
    state.owner = owner;
    state.channels = [...SIMULATED, line("email", `mail_${KEY}`)];
    const rest = shown(await page()).filter((id) => !SEQUENCES.includes(id));
    for (const [name, more] of Object.entries({
      "only simulated lines": [],
      "a line that came with old messages": [line("whatsapp_web", "sales")],
      "an old line with a name like a real one": [line("whatsapp_web", "web_sales")],
      "a real line that is off": [{ ...line("whatsapp_web", `web_${KEY}`), active: false }],
    })) {
      state.channels = [...SIMULATED, ...more];
      const html = await page();
      // The rest of the page stays, and the saved sequence has no name there.
      expect(
        shown(html).filter((id) => id !== "mail-simulate"),
        name,
      ).toEqual(rest.filter((id) => id !== "mail-simulate"));
      expect(html, name).not.toContain("conversations-sequences");
      expect(html, name).not.toContain("Visit");
    }
  }
});

it("shows the sequences again with the first real line of any kind", async () => {
  state.owner = true;
  for (const real of [
    line("email", `mail_${KEY}`),
    line("whatsapp_business", `wa_${KEY}`),
    line("whatsapp_web", `web_${KEY}`),
  ]) {
    state.channels = [...SIMULATED, real];
    const html = await page();
    expect(shown(html), real.lineKey).toEqual(expect.arrayContaining(SEQUENCES));
    expect(html, real.lineKey).toContain("Visit · sequence</option>");
    expect(html, real.lineKey).toContain("Visit · followup</option>");
  }
});

it("keeps the sequences while an enrollment runs or is paused, with the real line off", async () => {
  state.channels = [...SIMULATED, { ...line("email", `mail_${KEY}`), active: false }];
  const enrolled = (now: string) => ({
    id: "enrollment",
    sequenceName: "Visit",
    contactName: "Anna",
    state: now,
    currentStep: 1,
    totalSteps: 2,
    lastError: null,
    revision: "1",
  });
  for (const owner of [true, false]) {
    state.owner = owner;
    for (const [now, op] of [
      ["active", "pause"],
      ["paused", "resume"],
    ] as const) {
      state.enrollments = [enrolled("completed"), enrolled(now)];
      const html = await page();
      expect(html, now).toContain('data-testid="enrollment-enrollment"');
      expect(html, now).toContain(`name="op" value="${op}"`);
    }
    for (const now of ["completed", "stopped_reply", "stopped_manual", "stopped_channel"]) {
      state.enrollments = [enrolled(now)];
      expect(await page(), now).not.toContain("conversations-sequences");
    }
  }
});

it.each([
  ["manual", "Paused"],
  ["access", "lost access"],
  ["resuming", "Restart requested"],
])("shows the %s hold without offering enrollment", async (hold, label) => {
  state.hold = hold;
  state.channels = [...SIMULATED];
  const staff = await page();
  expect(staff).toContain("Paused");
  expect(staff).not.toMatch(/lost access|Restart requested/);
  expect(staff).toContain("1 step");
  expect(staff).not.toContain("conversations-enroll-form");
  expect(staff).not.toContain("/settings/automation#");
  state.owner = true;
  const html = renderToStaticMarkup(
    await ChannelsPage({
      searchParams: Promise.resolve({ notice: "sequence_saved", saved: "sequence" }),
    }),
  );
  expect(html).toContain(label);
  expect(html).toContain("Sending remains paused.");
  expect(html).toContain('href="/settings/automation#sequence-sequence"');
  expect(html).toContain('aria-label="Automation rules · Visit · sequence"');
  expect(html).not.toContain("conversations-enroll-form");
});

it("keeps the reminders of the appointments in both cases", async () => {
  state.owner = true;
  for (const more of [[], [line("whatsapp_web", `web_${KEY}`)]]) {
    state.channels = [...SIMULATED, ...more];
    expect(await page()).toContain('data-testid="web-reminder-site"');
  }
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
