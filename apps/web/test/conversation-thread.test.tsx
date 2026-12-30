// SPDX-License-Identifier: AGPL-3.0-only
// The open conversation: every state in words, the reason when nobody can reply, a choice
// instead of an id to type, and "no reply needed" with its way back.
import {
  type ConversationMessageRow,
  type ConversationQueueRow,
  type ConversationState,
  type ConversationThreadDetail,
  clearConversationQueue,
  whatsappManage,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { clearQueueAction, whatsappAction } from "../app/plugins/conversations/actions";
import { ConversationsInbox } from "../app/plugins/conversations/inbox";
import { translator } from "../i18n/translate";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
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
  clearConversationQueue: vi.fn(),
  whatsappManage: vi.fn(),
}));

const NOW = "2026-03-10T10:00:00Z";
const message: ConversationMessageRow = {
  id: "message",
  direction: "outbound",
  authorId: "anna",
  externalId: null,
  clientKey: "reply-1",
  deliveryStatus: "sent",
  body: "Apriamo alle nove",
  attachmentFileId: null,
  attachments: [],
  origin: "manual",
  label: "uncertain",
  restricted: false,
  imported: false,
  sentAt: "2026-03-10T08:30:00Z",
};
const line = {
  account: "1",
  phone: "12025550100",
  available: false,
  mine: true,
  manager: false,
  withinWindow: true,
  linked: true,
  operators: null,
  contacts: [],
};
const thread: ConversationThreadDetail = {
  id: "thread",
  queue: line,
  channelKind: "whatsapp_web",
  lineKey: "web_1",
  channelLabel: "WhatsApp Negozio",
  contactId: "elena",
  contactName: "Elena Prova",
  subject: null,
  state: "open",
  awaitingReply: true,
  lastMessageAt: "2026-03-10T08:30:00Z",
  messages: [message],
  hiddenRestrictedCount: 0,
  crossSiteDuplicate: null,
};
const may: ConversationState = {
  waits: true,
  mayAnswer: true,
  opposed: false,
  cleared: null,
  contacts: [],
  others: [],
};
const waiting: ConversationQueueRow = {
  opens: true,
  id: "next",
  since: "2026-03-10T07:00:00Z",
  channelKind: "email",
  lineKey: "default",
  channelLabel: "Email",
  contactId: "paolo",
  contactName: "Paolo Prova",
  follower: null,
  mine: true,
};
type Loose<T> = { [K in keyof T]?: T[K] | undefined };
function show(
  detail: Loose<ConversationThreadDetail> = {},
  state: Partial<ConversationState> | null = {},
  more: { phone?: string; rows?: ConversationQueueRow[]; locale?: "it" | "en" } = {},
) {
  return renderToStaticMarkup(
    <ConversationsInbox
      t={translator(more.locale ?? "it")}
      locale={more.locale ?? "it"}
      me="anna"
      queue={{
        ready: true,
        now: NOW,
        timeZone: "Europe/Rome",
        showText: false,
        waiting: 0,
        first: null,
        rows: more.rows ?? [],
        hasNext: false,
      }}
      channels={[]}
      filters={{ search: "", channel: "all", archived: false, page: 1 }}
      alerts={[]}
      selected={{ ...thread, ...detail } as ConversationThreadDetail}
      state={state ? { ...may, ...state } : null}
      {...(more.phone ? { phone: more.phone } : {})}
      team={[{ id: "sara", name: "Sara" }]}
    />,
  );
}
/** What a person reads: no tag, attribute or address. */
const words = (page: string) => page.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

it("says every state of a message in words, and what to do", () => {
  for (const [status, said] of [
    ["queued", "Sta partendo"],
    ["sent", "Inviato"],
    ["delivered", "Consegnato"],
    ["read", "Letto"],
    ["failed", "Non è partito"],
    ["uncertain", "Non sappiamo se è arrivato"],
  ] as const) {
    const page = words(show({ messages: [{ ...message, deliveryStatus: status }] }));
    expect(page, status).toContain(said);
    expect(page, status).toContain("Tu · 09:30");
    expect(page, status).not.toMatch(/queued|\bsent\b|delivered|\bread\b|failed|uncertain/);
  }
  const failed = (webFailure?: string) =>
    words(
      show({
        messages: [{ ...message, deliveryStatus: "failed", ...(webFailure ? { webFailure } : {}) }],
      }),
    );
  expect(failed()).toContain("Scrivi di nuovo, o chiama.");
  expect(failed("limit")).toContain("La linea ha raggiunto il suo limite.");
  expect(failed("blocked")).toContain("Controlla il collegamento, o chiama.");
  expect(failed("handed_over")).toContain("Il contatto è passato a un’altra persona");
  expect(failed("order_cancelled")).toContain("L’ordine è stato annullato prima dell’invio.");
  expect(words(show({ messages: [{ ...message, authorId: "sara" }] }))).toContain("Dal negozio ·");
  // What the customer wrote has no state of delivery.
  const inbound = words(
    show({ messages: [{ ...message, direction: "inbound", deliveryStatus: "received" }] }),
  );
  expect(inbound).toContain("Elena Prova · 09:30");
  expect(inbound).not.toContain("received");
});

it("says when the check for a contact at another site did not run", () => {
  const said = "Troppi controlli dei doppioni in poco tempo, quindi questo non è stato fatto.";
  expect(words(show({ duplicateCheckLimited: true }))).toContain(said);
  expect(words(show())).not.toContain(said);
});

it("never asks for an id: the contacts and the conversations are chosen", () => {
  const unknown = { contactId: null, contactName: null, queue: { ...line, linked: false } };
  const contacts = [
    { id: "id-of-elena", name: "Elena Prova" },
    { id: "id-of-elio", name: "Elio Prova" },
  ];
  for (const page of [
    show(unknown, { contacts }),
    show({ ...unknown, queue: undefined, lineKey: "mail_1", channelKind: "email" }, { contacts }),
  ]) {
    expect(page).toContain('<option value="id-of-elena">Elena Prova</option>');
    expect(page).not.toMatch(/<input[^>]*name="(target|contactId)"/);
    expect(words(page)).not.toMatch(/\bID\b|id-of/);
  }
  expect(words(show(unknown))).toContain("Nessun contatto che segui ha questo numero.");

  const others = [{ id: "id-of-other", lastMessageAt: "2026-03-09T09:00:00Z" }];
  const join = show({}, { others });
  expect(join).toContain('<option value="id-of-other">Ultimo messaggio: 9 mar, 10:00</option>');
  expect(join).toContain('value="join"');
  expect(show({}, {})).not.toContain('value="join"');
});

it("asks for the number only on a line that does not give it, then offers who has it", () => {
  const hidden = {
    channelKind: "whatsapp_business" as const,
    contactId: null,
    queue: { ...line, linked: false, unverified: true },
  };
  const before = show(hidden);
  expect(before).toMatch(/<input[^>]*name="phone"/);
  expect(words(before)).not.toContain("Nessun contatto che segui");
  const contacts = [{ id: "id-of-elena", name: "Elena Prova" }];
  const after = show(hidden, { contacts }, { phone: "+1 202 555 0150" });
  expect(after).toContain('<input type="hidden" name="phone" value="12025550150"/>');
  expect(after).toContain("Elena Prova</option>");
  expect(words(show(hidden, {}, { phone: "+1 202 555 0150" }))).toContain(
    "Nessun contatto che segui ha questo numero.",
  );
});

it("gives the reason in one line where nobody can reply, without the form", () => {
  const simulated = { queue: undefined, channelKind: "simulated" as const, lineKey: "sales" };
  const cases: [string, string, string][] = [
    ["opposed", show({}, { opposed: true }), "Ha chiesto di non ricevere messaggi."],
    [
      "nobody",
      show({ queue: { ...line, mine: false, available: true } }),
      "Prendila per rispondere",
    ],
    ["other", show({ queue: { ...line, mine: false } }), "La segue un’altra persona"],
    ["reads", show({ queue: undefined }, { mayAnswer: false }), "ma non rispondere"],
    ["old number", show({}, { left: true }), "ma non rispondere"],
    [
      "reads, archived",
      show({ ...simulated, state: "archived" }, { mayAnswer: false }),
      "ma non rispondere",
    ],
    ["window", show({ queue: { ...line, withinWindow: false } }), "24 ore"],
    ["archived", show({ state: "archived" }), "è archiviata"],
  ];
  for (const [name, page, reason] of cases) {
    expect(words(page), name).toContain(reason);
    expect(page, name).not.toContain("conversations-reply-form");
  }
  const open = show();
  expect(open).toContain("conversations-reply-form");
  expect(open).not.toContain("conversations-reason");
  // Outside WhatsApp Web an archived conversation still takes a reply from who may answer.
  expect(show({ ...simulated, state: "archived" })).toContain("conversations-reply-form");
  // A database without the queue says nothing of it, and the reply stays.
  expect(show({}, null)).toContain("conversations-reply-form");
});

it("offers no reply needed to who may answer, and the way back", () => {
  expect(words(show())).toContain("Non serve risposta");
  expect(show({}, { mayAnswer: false })).not.toContain("conversations-clear");
  // The number is not of the contact any more: the customer still leaves the queue.
  expect(show({}, { left: true })).toContain("conversations-clear");
  expect(show({}, { waits: false })).not.toContain("conversations-clear");
  expect(show({ state: "archived" })).not.toContain("conversations-clear");
  const cleared = show({}, { waits: false, cleared: { at: "2026-03-10T09:00:00Z", by: "Sara" } });
  expect(words(cleared)).toContain("Non serve risposta: Sara, 10:00");
  expect(words(cleared)).toContain("Rimetti fra chi aspetta");
  expect(cleared).toContain('name="undo" value="1"');
});

it("tells how no reply needed ended", async () => {
  const run = async (undo: boolean) => {
    const form = new FormData();
    form.set("threadId", "thread");
    if (undo) form.set("undo", "1");
    const thrown = await clearQueueAction(form).catch((error: unknown) => error);
    return /thread=thread&notice=(\w+)/.exec(String((thrown as { digest?: string }).digest))?.[1];
  };
  const clear = vi.mocked(clearConversationQueue);
  clear.mockResolvedValueOnce(true);
  expect(await run(false)).toBe("cleared");
  expect(clear).toHaveBeenCalledWith("pool", "company", "person", "thread", false);
  clear.mockResolvedValueOnce(true);
  expect(await run(true)).toBe("restored");
  clear.mockResolvedValueOnce(false);
  expect(await run(true)).toBe("changed");
  clear.mockRejectedValueOnce(new Error("denied"));
  expect(await run(false)).toBe("error");
});

it("draws the conversation again for who takes it", async () => {
  const form = new FormData();
  form.set("thread", "thread");
  form.set("operation", "claim");
  const thrown = await whatsappAction(form).catch((error: unknown) => error);
  expect(vi.mocked(whatsappManage).mock.calls[0]?.[1]).toBe("claim");
  // The address differs from the one of the row only in the hash, which alone changes nothing.
  expect(String((thrown as { digest?: string }).digest)).toContain("?thread=thread;");
  expect(revalidatePath).toHaveBeenCalledWith("/plugins/com.weft.conversations");
});

it("goes on to who has waited longest among the others", () => {
  const rows = [{ ...waiting, id: "thread" }, { ...waiting, opens: false, id: undefined }, waiting];
  const page = show({}, {}, { rows: rows as ConversationQueueRow[] });
  expect(words(page)).toContain("Il prossimo: Paolo Prova, aspetta da 3 ore");
  expect(page).toContain("thread=next#conversation");
  expect(words(show({}, {}, { rows, locale: "en" } as never))).toContain("Next: Paolo Prova");
  expect(show()).not.toContain("conversations-next");
});
