// SPDX-License-Identifier: AGPL-3.0-only
// The list of Conversations: the words of each state, and what a colleague's customer shows.
import { type ConversationQueue, type ConversationQueueRow, setConversationText } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { showTextAction } from "../app/plugins/conversations/actions";
import {
  momentText,
  QueueList,
  queuePath,
  scalePlace,
  waitText,
} from "../app/plugins/conversations/queue";
import { translator } from "../i18n/translate";

vi.mock("next/headers", () => import("./fake-request"));
vi.mock("../lib/database", () => ({ businessPool: () => "pool" }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/visitor", () => ({
  refuseRestricted: async () => undefined,
  requirePerson: async () => "person",
}));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  setConversationText: vi.fn(),
}));

const NOW = "2026-03-10T09:00:00Z";
const it_ = translator("it");
const base: ConversationQueueRow = {
  opens: true,
  id: "thread-1",
  since: "2026-03-10T06:00:00Z",
  channelKind: "whatsapp_business",
  lineKey: "wa_1",
  channelLabel: "WhatsApp Negozio",
  contactId: "anna",
  contactName: "Anna Prova",
  follower: null,
  mine: true,
  state: "open",
  customerWaits: true,
  unsent: null,
  opposed: false,
  lastMessageAt: "2026-03-10T06:00:00Z",
  lastDirection: "inbound",
  lastStatus: "received",
  cleared: null,
};
const show = (rows: ConversationQueueRow[], more: Partial<ConversationQueue> = {}, page = 1) =>
  renderToStaticMarkup(
    <QueueList
      t={it_}
      locale="it"
      queue={{
        now: NOW,
        ready: true,
        timeZone: "Europe/Rome",
        showText: false,
        waiting: rows.filter((row) => row.since).length,
        first: rows.find((row) => row.since)?.since ?? null,
        rows,
        hasNext: false,
        ...more,
      }}
      channels={[{ kind: "email", lineKey: "default", label: "Email" }]}
      filters={{ search: "", channel: "all", archived: false, page }}
      selected={null}
      fresh={new Set(["thread-1"])}
    />,
  );
const failed = (reason: string | null, status: "failed" | "queued" = "failed", at = NOW) =>
  show([{ ...base, unsent: { status, reason, at } }]);

it("says how many wait and for how long, and dates every row", () => {
  const page = show([
    base,
    { ...base, id: "thread-2", since: null, lastMessageAt: "2026-03-08T16:20:00Z" },
  ]);
  expect(page).toContain("1 conversazione aspetta.");
  expect(page).toContain("La prima da 3 ore.");
  expect(page).toContain("Aspetta da 3 ore");
  expect(page).toContain("8 mar, 17:20");
  expect(page.match(/>Nuovo</g)).toHaveLength(1);
  expect(show([])).toContain("Nessuno aspetta una risposta.");
});

it("says what to do about a message that did not leave, never the name of a state", () => {
  for (const [page, words] of [
    [failed(null), "Apri e scrivi di nuovo, o chiama."],
    [failed("limit"), "la linea ha raggiunto il suo limite"],
    [failed("blocked"), "la linea non poteva scrivere a questa persona"],
    [failed("handed_over"), "prima il contatto è passato a un’altra persona"],
    [failed("order_cancelled"), "prima l’ordine è stato annullato"],
    [failed(null, "queued"), "Il messaggio sta partendo."],
    [failed(null, "queued", "2026-03-10T08:00:00Z"), "Un messaggio non è ancora partito."],
    [
      show([{ ...base, since: null, lastDirection: "outbound", lastStatus: "uncertain" }]),
      "Non sappiamo se il messaggio è arrivato. Guarda il telefono.",
    ],
    [show([{ ...base, since: null, opposed: true }]), "una persona può chiamare"],
    [
      show([{ ...base, since: null, cleared: { at: "2026-03-09T09:00:00Z", by: "Sara Prova" } }]),
      "Non serve risposta: Sara Prova, 9 mar, 10:00",
    ],
  ] as const) {
    expect(page).toContain(words);
    expect(page).not.toMatch(/failed|queued|uncertain|handed_over|order_cancelled|com\.weft\.wh/);
  }
});

it("opens the contact, and not the conversation, of a colleague's customer", () => {
  const row: ConversationQueueRow = {
    opens: false,
    since: base.since,
    channelKind: "email",
    lineKey: "mail_1",
    channelLabel: "Email",
    contactId: "bruno",
    contactName: "Bruno Prova",
    follower: "Sara Prova",
    mine: false,
    canGive: false,
  };
  const page = show([row], { showText: true });
  expect(page).toContain('href="/contacts/bruno"');
  expect(page).not.toContain("thread=");
  expect(page).toContain("Segue Sara Prova");
  expect(page).toContain("si apre solo a chi segue il contatto");
  expect(page).not.toContain("Messaggio riservato");
  expect(page).not.toContain("#give");
  expect(show([{ ...row, follower: null, canGive: true }])).toContain("/contacts/bruno#give");
  expect(show([{ ...row, follower: null }])).toContain("Segue un’altra persona");
});

it("shows a text or its reserve only in the rows that carry one", () => {
  const page = show(
    [
      { ...base, text: "Arrivo alle 9", subject: "Consegna", reserved: false },
      { ...base, id: "thread-2", text: null, subject: null, reserved: true },
      { ...base, id: "thread-3", text: "[Media]", reserved: false, lastDirection: "outbound" },
    ],
    { showText: true },
  );
  expect(page).toContain("Arrivo alle 9");
  expect(page).toContain("Consegna");
  expect(page.match(/Messaggio riservato/g)).toHaveLength(1);
  expect(page).toContain("Risposta: Allegato");
  expect(page).toContain("Nascondi il testo dell’ultimo messaggio");
  expect(show([base])).toContain("Mostra il testo dell’ultimo messaggio");
});

it("keeps the filters from page to page", () => {
  expect(queuePath({ search: "a b", channel: "email:default", page: 2 })).toMatch(
    /\?q=a\+b&channel=email%3Adefault&page=2$/,
  );
  expect(show([base], { hasNext: true }, 2)).toContain("page=3");
  expect(show([base])).not.toContain('rel="next"');
});

it("counts waits and dates from the clock of the company", () => {
  const wait = (minutes: number) =>
    waitText(new Date(Date.parse(NOW) - minutes * 60_000).toISOString(), NOW, "it", it_);
  expect([0, 5, 60, 1439, 1440, 2880].map(wait)).toEqual([
    "ora",
    "5 minuti",
    "1 ora",
    "23 ore",
    "1 giorno",
    "2 giorni",
  ]);
  // 23:30 in Rome is still the day before.
  expect(momentText("2026-03-09T22:30:00Z", NOW, "it", "Europe/Rome")).toBe("9 mar, 23:30");
  expect(momentText("2026-03-09T23:30:00Z", NOW, "it", "Europe/Rome")).toBe("00:30");
  expect(momentText("2025-03-09T23:30:00Z", NOW, "it", "Europe/Rome")).toContain("2025");
  expect([0, 10, 60, 240, 1440, 9999].map(scalePlace)).toEqual([0, 14, 40, 66, 88, 100]);
});

it("shows the list of before on a database without the queue", () => {
  const { cleared: _, unsent: __, opposed: ___, customerWaits: ____, ...before } = base;
  const page = show([{ ...before, since: null }], { ready: false });
  expect(page).toContain(base.contactName ?? "");
  for (const absent of [
    "queue__summary",
    'type="search"',
    "conversations-text",
    "Nessuno aspetta",
    "07:00",
  ])
    expect(page).not.toContain(absent);
});

it("changes the choice of the person and goes back to the same list only", async () => {
  for (const [back, target] of [
    [queuePath({ search: "anna" }), queuePath({ search: "anna" })],
    ["https://evil.example.test/", queuePath({})],
    ["/settings", queuePath({})],
  ] as const) {
    const form = new FormData();
    form.set("show", "1");
    form.set("back", back);
    const thrown = await showTextAction(form).catch((error: unknown) => error);
    expect(String((thrown as { digest?: string }).digest)).toContain(`;${target};`);
  }
  expect(setConversationText).toHaveBeenCalledWith("pool", "company", "person", true);
});
