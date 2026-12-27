// SPDX-License-Identifier: AGPL-3.0-only
import { executeConfirmation, reviewConfirmation } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { decideAction } from "../app/confirm/[id]/actions";
import ReviewPage from "../app/confirm/[id]/page";
import { NotificationList } from "../app/notifications/entry";
import { translator } from "../i18n/translate";
import { resetFakeRequest } from "./fake-request";

vi.mock("next/headers", () => import("./fake-request"));
vi.mock("../lib/database", () => ({ businessPool: () => ({}) }));
vi.mock("../lib/company", () => ({ instanceCompanyId: () => "company" }));
vi.mock("../lib/visitor", () => ({
  requirePerson: async () => ({}),
  refuseRestricted: async () => {},
}));
vi.mock("../app/contacts/read", () => ({ viewer: async () => ({}) }));
vi.mock("@weft/core", async (original) => ({
  ...(await original<typeof import("@weft/core")>()),
  reviewConfirmation: vi.fn(),
  executeConfirmation: vi.fn(),
}));

const id = "00000000-0000-4000-8000-000000000001";
const page = async () =>
  renderToStaticMarkup(await ReviewPage({ params: Promise.resolve({ id }) }));
const review = {
  state: "pending",
  label: "Demo",
  digest: "hash",
  nonce: "challenge",
  expires: "2030-01-01T10:00:00Z",
  view: {
    target: id,
    action: "core.contact.status_changed_many",
    contacts: [{ id, name: "Example", status: { readyKey: "new", label: null } }],
    destination: { label: null, readyKey: "lost" },
    timeZone: "UTC",
  },
} as const;
beforeEach(() => {
  vi.clearAllMocks();
  resetFakeRequest({ acceptLanguage: "it" });
});

it("opens from the bell and renders the reviewed change with one decision form", async () => {
  const html = renderToStaticMarkup(
    <NotificationList
      rows={[
        {
          id,
          kind: "assistant_confirmation",
          confirmation: id,
          createdAt: review.expires,
          read: false,
        },
      ]}
      when={new Intl.DateTimeFormat("it")}
      t={translator("it")}
    />,
  );
  expect(html).toContain(`href="/confirm/${id}"`);
  vi.mocked(reviewConfirmation).mockResolvedValue({
    ...review,
    view: { ...review.view, contacts: [...review.view.contacts] },
  });
  const form = await page();
  expect(form).toContain("Example");
  expect(form).toContain("Demo · Valida fino alle");
  vi.mocked(reviewConfirmation).mockResolvedValue({
    ...review,
    actorName: "Example",
    assistantKind: "key",
    view: { ...review.view, contacts: [...review.view.contacts] },
  });
  expect(await page()).toContain("Assistente di Example (chiave personale: Demo)");
  expect(form.replace(/<[^>]*>/g, "")).not.toContain(id);
  expect(form).toContain('value="approved"');
  expect(form).toContain('value="denied"');
  expect(form).not.toContain('value="retry"');
  expect(executeConfirmation).not.toHaveBeenCalled();
});
it("names taxes included on both totals when reviewing an order change", async () => {
  const document = {
    tax: {
      mode: "included_only" as const,
      pluginId: "com.example.tax",
      regimeId: "included",
      version: "1.0.0",
      currency: "EUR",
      rounding: "half_up" as const,
      rule: "none" as const,
      categories: [],
    },
    discountBps: 0,
    lines: [],
    totals: { grossMinor: 1200n, payableMinor: 1200n },
  };
  vi.mocked(reviewConfirmation).mockResolvedValue({
    ...review,
    view: {
      ...review.view,
      action: "core.order.revised",
      contacts: [],
      destination: null,
      document,
      proposed: { ...document, totals: { grossMinor: 1800n, payableMinor: 1800n } },
    },
  });
  const html = await page();
  expect(html.match(/Imposte incluse/g)).toHaveLength(2);
  expect(html).not.toMatch(/IVA|Imponibile|0%/);
});

it("offers retry only after approval and explains changed and expired requests", async () => {
  vi.mocked(reviewConfirmation).mockResolvedValue({
    ...review,
    state: "approved",
    nonce: null,
    view: { ...review.view, contacts: [...review.view.contacts] },
  });
  const html = await page();
  expect(html).toContain("Riprova");
  expect(html).not.toContain('name="nonce"');
  for (const state of ["changed", "expired"] as const) {
    vi.mocked(reviewConfirmation).mockResolvedValue({ state });
    const result = await page();
    expect(result).toContain(state === "changed" ? "cambiata" : "Scaduta");
    expect(result).not.toContain('name="decision"');
  }
});
it("runs the reserved operation only for a successful approval", async () => {
  const form = new FormData();
  form.set("id", id);
  form.set("decision", "approved");
  form.set("nonce", "challenge");
  form.set("digest", "hash");
  form.set("target", "ignored");
  vi.mocked(reviewConfirmation)
    .mockResolvedValueOnce({ state: "changed" })
    .mockResolvedValueOnce({
      ...review,
      state: "approved",
      nonce: null,
      view: { ...review.view, contacts: [...review.view.contacts] },
    });
  await expect(decideAction(form)).rejects.toThrow("NEXT_REDIRECT");
  expect(executeConfirmation).not.toHaveBeenCalled();
  await expect(decideAction(form)).rejects.toThrow("NEXT_REDIRECT");
  expect(executeConfirmation).toHaveBeenCalledExactlyOnceWith({}, "company", {}, id);
});

it("prevents framing the review and keeps the link through sign-in", async () => {
  const { default: config } = await import("../next.config");
  const { signInDestination } = await import("../lib/destination");
  const rules = await config.headers?.();
  const review = rules?.find((rule) => rule.source === "/confirm/:path*");
  expect(review?.headers).toEqual(
    expect.arrayContaining([
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "X-Frame-Options", value: "DENY" },
    ]),
  );
  expect(signInDestination(`/confirm/${id}`)).toBe(`/confirm/${id}`);
  expect(signInDestination(`/confirm/${id}?decision=approved`)).toBeUndefined();
});

it("offers the iPhone setup hint in both languages and keeps removal available at the device limit", async () => {
  const { PushSettings } = await import("../app/notifications/push-settings");
  for (const locale of ["en", "it"] as const) {
    const t = translator(locale);
    const html = renderToStaticMarkup(<PushSettings devices={[]} publicKey="" locale={locale} />);
    expect(html).toContain(t("push.enable"));
    expect(html).toContain(t("push.iphone"));
    const devices = Array.from({ length: 5 }, (_, i) => ({
      id: String(i),
      label: `Phone ${i + 1}`,
      current: false,
    }));
    const full = renderToStaticMarkup(
      <PushSettings devices={devices} publicKey="" locale={locale} />,
    );
    expect(full).toContain(t("push.limit"));
    expect(full).not.toContain(t("push.enable"));
    expect(full.match(/<button/g)).toHaveLength(5);
  }
});

it("labels the contacts and the role changes without displaying identifiers", async () => {
  const second = "00000000-0000-4000-8000-000000000002";
  for (const action of ["core.contact.merged", "core.contact.unmerged"] as const) {
    vi.mocked(reviewConfirmation).mockResolvedValue({
      ...review,
      view: {
        ...review.view,
        action,
        destination: null,
        contacts: [
          review.view.contacts[0],
          { ...review.view.contacts[0], id: second, name: "Related" },
        ],
        moved: { note: 1 },
      },
    });
    const html = await page();
    const visible = html.replace(/<[^>]*>/g, "");
    expect(visible).toContain("RestaExample");
    expect(visible).toContain(
      action === "core.contact.merged" ? "Viene unitoRelated" : "Viene ripristinatoRelated",
    );
    expect(visible).toContain(
      action === "core.contact.merged"
        ? "Dati visibili da trasferire"
        : "Dati visibili da restituire",
    );
    expect(visible).toContain("Note 1");
    expect(visible).not.toContain(id);
    expect(visible).not.toContain(second);
    expect(html.includes("/contacts/" + second)).toBe(action === "core.contact.merged");
  }
  vi.mocked(reviewConfirmation).mockResolvedValue({
    ...review,
    view: {
      ...review.view,
      action: "core.person.roles_set",
      destination: null,
      contacts: [],
      member: "Member",
      before: [{ name: null, ready_key: "sales" }],
      after: [{ name: null, ready_key: "site_manager" }],
    },
  });
  const visible = (await page()).replace(/<[^>]*>/g, "");
  expect(visible).toContain("Member");
  expect(visible).toContain("Adesso: Commerciale");
  expect(visible).toContain("Dopo la conferma: Responsabile di sede");
  expect(visible).not.toContain(id);
});

it("names who has the contact, who receives it and what stops", async () => {
  vi.mocked(reviewConfirmation).mockResolvedValue({
    ...review,
    view: {
      ...review.view,
      action: "core.contact.handed_over",
      destination: null,
      contacts: [review.view.contacts[0]],
      handover: { from: "Giulia", to: "Marco", stops: ["quotes", "mail"] },
    },
  });
  const visible = (await page()).replace(/<[^>]*>/g, "");
  expect(visible).toContain("Passa questo contatto a un collega");
  expect(visible).toContain("Adesso · Giulia");
  expect(visible).toContain("Dopo la conferma · Marco");
  expect(visible).toContain(
    "Le email in un'altra casella restano chiuse per Marco.".replace("'", "&#x27;"),
  );
  expect(visible).not.toContain(id);
});

it("says in the history that nobody recorded who added an imported contact", async () => {
  const { HistorySection } = await import("../app/history/section");
  const render = (more: object, locale: "en" | "it" = "en") =>
    renderToStaticMarkup(
      <HistorySection
        t={translator(locale)}
        locale={locale}
        kind="contact"
        id={id}
        answer={undefined}
        history={{
          rows: [
            {
              id,
              action: "core.contact.imported",
              version: 1,
              canUndo: false,
              outcome: "succeeded",
              occurredAt: "2030-01-01T10:14:00Z",
              actorName: null,
              imported: true,
              ...more,
            },
          ],
          timeZone: "Europe/Rome",
          next: null,
          canEditPhone: false,
        }}
      />,
    );
  const missing = { originalAuthorNotRecorded: true };
  const dated = { ...missing, originalOccurredAt: "2019-10-10T08:00:00Z" };
  expect(render(missing)).toContain("<bdi>Author not recorded</bdi>");
  expect(render(dated)).toMatch(/<bdi>Author not recorded · Original date: [^<]*2019/);
  expect(render(dated, "it")).toMatch(/<bdi>Autore non registrato · Data originale: [^<]*2019/);
  expect(render({ originalAuthorName: "Giulia" })).toContain("<bdi>Original author: Giulia</bdi>");
});

it("shows the approval clock in company time only with visible assistant attribution", async () => {
  const { HistorySection } = await import("../app/history/section");
  const entry = {
    id,
    action: "core.contact.merged",
    version: 1,
    canUndo: false,
    outcome: "succeeded" as const,
    occurredAt: "2030-01-01T10:14:00Z",
    assistantLabel: "Demo",
  };
  const render = (
    actorName: string | null,
    confirmedAt?: string,
    assistantKind: "access" | "key" = "access",
  ) =>
    renderToStaticMarkup(
      <HistorySection
        t={translator("it")}
        locale="it"
        kind="contact"
        id={id}
        answer={undefined}
        history={{
          rows: [{ ...entry, actorName, assistantKind, ...(confirmedAt ? { confirmedAt } : {}) }],
          timeZone: "Europe/Rome",
          next: null,
          canEditPhone: false,
        }}
      />,
    );
  const approved = "2030-01-01T10:12:00Z";
  expect(render("Example")).toContain("Assistente di Example (Demo)");
  expect(render("Example", approved, "key")).toContain(
    "Assistente di Example (chiave personale: Demo)",
  );
  expect(render(null, approved, "key")).not.toContain("Demo");
  expect(render("Example", approved)).toContain("Confermato da Example alle 11:12");
  expect(render("Example")).not.toContain("Confermato");
  expect(render(null, approved)).not.toContain("Confermato");
  expect(render(null, approved)).not.toContain("Demo");
});
