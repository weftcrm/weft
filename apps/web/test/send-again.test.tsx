// SPDX-License-Identifier: AGPL-3.0-only
// The reply a hand-over stopped: what the inbox says of it, and sending it again.
import { type ConversationMessageRow, sendConversationReplyAgain } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { sendAgainAction } from "../app/plugins/conversations/actions";
import { ConversationsInbox } from "../app/plugins/conversations/inbox";
import { translator } from "../i18n/translate";

vi.mock("next/headers", () => import("./fake-request"));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/log", () => ({ logEvent: () => undefined }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => "person",
}));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  sendConversationReplyAgain: vi.fn(),
}));

const stopped: ConversationMessageRow = {
  id: "stopped",
  direction: "outbound",
  authorId: "giulia",
  externalId: null,
  clientKey: "reply-1",
  deliveryStatus: "failed",
  webFailure: "handed_over",
  body: "See you on Monday",
  attachmentFileId: null,
  attachments: [],
  origin: "manual",
  label: "uncertain",
  restricted: false,
  imported: false,
  sentAt: "2026-01-01T09:00:00Z",
};
const queue = {
  account: "1",
  phone: "390000",
  available: false,
  mine: true,
  manager: false,
  withinWindow: true,
  linked: true,
  operators: null,
  contacts: [],
};

function inbox(messages: ConversationMessageRow[], line = queue, locale: "en" | "it" = "en") {
  return renderToStaticMarkup(
    <ConversationsInbox
      t={translator(locale)}
      locale={locale}
      queue={{
        now: "2026-01-01T09:00:00Z",
        ready: true,
        timeZone: "Europe/Rome",
        showText: false,
        waiting: 0,
        first: null,
        rows: [],
        hasNext: false,
      }}
      me="giulia"
      channels={[]}
      filters={{ search: "", channel: "all", archived: false, page: 1 }}
      alerts={[]}
      selected={{
        id: "thread",
        queue: line,
        channelKind: "whatsapp_business",
        lineKey: "wa_1",
        channelLabel: "Line",
        contactId: "anna",
        contactName: "Anna",
        subject: null,
        state: "open",
        awaitingReply: false,
        lastMessageAt: "2026-01-01T09:00:00Z",
        messages,
        hiddenRestrictedCount: 0,
        crossSiteDuplicate: null,
      }}
    />,
  );
}

it("says that the reply did not leave, and offers to send it again", () => {
  const english = inbox([stopped]);
  expect(english).toContain("Did not leave");
  expect(english).toContain("The contact passed to another person before it was sent.");
  expect(english).toContain("Send again");
  const italian = inbox([stopped], queue, "it");
  expect(italian).toContain("Invia di nuovo");
});

it("offers it only to who may write now, and once", () => {
  for (const [name, page] of Object.entries({
    "a line of somebody else": inbox([stopped], { ...queue, mine: false }),
    "outside the answer window": inbox([stopped], { ...queue, withinWindow: false }),
    "sent again already": inbox([
      stopped,
      { ...stopped, id: "new", clientKey: "again:stopped", webFailure: "limit" },
    ]),
    "a quote letter": inbox([{ ...stopped, clientKey: "quote-letter:1" }]),
    "a reminder": inbox([{ ...stopped, clientKey: "reminder:1" }]),
    "an approved template": inbox([{ ...stopped, body: "welcome (it)" }]),
    "another failure": inbox([{ ...stopped, webFailure: "limit" }]),
  }))
    expect(page, name).not.toContain("Send again");
});

beforeEach(() => vi.mocked(sendConversationReplyAgain).mockReset());

it("tells how the second sending ended", async () => {
  const send = vi.mocked(sendConversationReplyAgain);
  const form = new FormData();
  form.set("threadId", "thread");
  form.set("messageId", "stopped");
  const notice = async () => {
    const error = await sendAgainAction(form).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    return /thread=thread&notice=(\w+)/.exec(String((error as { digest?: string })?.digest))?.[1];
  };
  send.mockResolvedValueOnce({ messageId: "new", deduplicated: false, deliveryStatus: "sent" });
  expect(await notice()).toBe("sent");
  expect(send).toHaveBeenCalledWith({}, "company", "person", {
    threadId: "thread",
    messageId: "stopped",
  });
  send.mockResolvedValueOnce({ messageId: "new", deduplicated: true, deliveryStatus: "sent" });
  expect(await notice()).toBe("deduplicated");
  send.mockResolvedValueOnce({ messageId: "new", deduplicated: false, deliveryStatus: "queued" });
  expect(await notice()).toBe("uncertain");
  send.mockRejectedValueOnce(new RangeError("Invalid reply"));
  expect(await notice()).toBe("error");
});
