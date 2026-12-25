// SPDX-License-Identifier: AGPL-3.0-only
// Writing first: a contact, then a channel. A closed channel gives its reason and no button.
import { type ConversationStart, type StartReason, startConversation } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { startAction } from "../app/plugins/conversations/actions";
import { Write, type WriteFirst } from "../app/plugins/conversations/write";
import { translator } from "../i18n/translate";

vi.mock("next/headers", () => import("./fake-request"));
vi.mock("../lib/database", () => ({ businessPool: () => "pool" }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/log", () => ({ logEvent: () => undefined }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => "person",
}));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  startConversation: vi.fn(),
}));

type Channel = ConversationStart["channels"][number];
const open: Channel = {
  channelId: "channel-1",
  channelKind: "whatsapp_business",
  lineKey: "shop",
  channelLabel: "WhatsApp Negozio",
  phone: "12025550150",
  reason: null,
  thread: null,
};
const words = (page: string) => page.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const show = (write: Partial<WriteFirst>, locale: "it" | "en" = "it") =>
  renderToStaticMarkup(
    <Write
      t={translator(locale)}
      write={{ search: "", contacts: [], start: null, ...write }}
      filters={{ search: "", channel: "all", archived: false, page: 1 }}
    />,
  );
const channels = (...list: Partial<Channel>[]) =>
  show({
    start: {
      contactId: "elena",
      contactName: "Elena Prova",
      channels: list.map((channel) => ({ ...open, ...channel })),
    },
  });

it("finds the contact by a search, and shows no list before it", () => {
  expect(show({})).toContain('name="who"');
  expect(words(show({}))).not.toContain("Nessun contatto");
  expect(words(show({ search: "Zeno" }))).toContain("Nessun contatto con questa ricerca.");
  const found = show({
    search: "Elena",
    contacts: [{ id: "elena", name: "Elena Prova", siteName: "Centro", assigneeName: null }],
  });
  expect(found).toContain("write=elena#conversation");
  expect(words(found)).toContain("Elena Prova");
});

it("gives an open channel its number and one button", () => {
  const page = channels({});
  expect(words(page)).toContain("Al numero +12025550150, con un modello approvato.");
  expect(page).toContain('<input type="hidden" name="contact" value="elena"/>');
  expect(page).toContain('<input type="hidden" name="channel" value="channel-1"/>');
  expect(page.match(/<button/g)).toHaveLength(1);
});

it("says in one line why a channel is closed, without a button", () => {
  const reasons: Record<StartReason, string> = {
    off: "Questa linea è spenta",
    line: "Non sei fra le persone di questa linea.",
    follow: "solo chi segue il contatto",
    phone: "non ha un numero di telefono",
    opposed: "Puoi chiamare.",
    consent: "Manca il consenso",
    mail: "puoi solo rispondere a chi ha scritto",
    web: "WhatsApp Web può solo rispondere",
  };
  for (const [reason, said] of Object.entries(reasons)) {
    const page = channels({ reason: reason as StartReason, phone: null });
    expect(words(page), reason).toContain(said);
    expect(page, reason).not.toContain("<button");
  }
  expect(words(channels())).toContain("Non c’è ancora un canale da cui scrivere.");
});

it("leads to the conversation that is already open", () => {
  const page = channels({ thread: "thread-1", reason: "web", phone: null });
  expect(page).toContain("thread=thread-1#conversation");
  expect(page).not.toContain("<button");
});

it("opens the conversation, and comes back to the channels when it is refused", async () => {
  const form = new FormData();
  form.set("contact", "elena");
  form.set("channel", "channel-1");
  vi.mocked(startConversation).mockResolvedValueOnce("thread-9");
  await expect(startAction(form)).rejects.toMatchObject({
    digest: expect.stringContaining("thread=thread-9#conversation"),
  });
  expect(startConversation).toHaveBeenCalledWith("pool", "company", "person", {
    contactId: "elena",
    channelId: "channel-1",
  });
  vi.mocked(startConversation).mockRejectedValueOnce(new Error("denied"));
  await expect(startAction(form)).rejects.toMatchObject({
    digest: expect.stringContaining("write=elena&notice=changed"),
  });
});
