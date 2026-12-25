// SPDX-License-Identifier: AGPL-3.0-only
// The choices of the notifications page with a mail service, without one, and when nobody said.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import NotificationsPage from "../app/notifications/page";
import { resetFakeRequest } from "./fake-request";

vi.mock("next/headers", () => import("./fake-request"));
vi.mock("next/navigation", () => ({
  usePathname: () => "/notifications",
  useRouter: () => ({ push: () => undefined }),
}));
const state = vi.hoisted(() => ({ mail: null as boolean | null, email: false }));
vi.mock("../app/contacts/read", () => ({ viewer: async () => ({ kind: "user", id: "x" }) }));
vi.mock("../app/notifications/read", () => ({
  readNotificationsFor: async () => ({
    available: true,
    page: { rows: [], next: null, unread: 0, timeZone: "Europe/Rome" },
    devices: undefined,
    preferences: {
      kinds: ["new_contact", "task_assigned"].map((kind) => ({
        kind,
        inApp: true,
        email: state.email,
      })),
      locale: null,
      mail: state.mail,
    },
  }),
}));

const NEW = "A new contact or request arrives from Meta or from the website";
const OFF = "Weft has no mail service here, so it sends no email.";
/** The page, and the form of each choice by its kind. */
async function page(mail: boolean | null, email = false) {
  Object.assign(state, { mail, email });
  const html = renderToStaticMarkup(await NotificationsPage());
  const forms = html.split("<form").filter((form) => form.includes('name="kind"'));
  const form = (kind: string) => forms.find((text) => text.includes(`value="${kind}"`)) ?? "";
  return { html, form };
}

beforeEach(() => resetFakeRequest({ cookie: "en" }));

it.each([true, null])(
  "offers the email of a new contact when the mail service says %s",
  async (mail) => {
    const { html, form } = await page(mail);
    expect(html).not.toContain(OFF);
    expect(form("new_contact")).toContain(NEW);
    expect(html.indexOf("A task or an appointment"), "the task first").toBeLessThan(
      html.indexOf(NEW),
    );
    expect(form("new_contact").match(/type="checkbox"/g), "the bell is not a choice").toHaveLength(
      1,
    );
    expect(form("new_contact")).toContain('<input type="hidden" name="inApp" value="on"/>');
    expect(form("new_contact")).toContain("Send me an email");
    expect(form("task_assigned").match(/type="checkbox"/g)).toHaveLength(2);
  },
);

it("offers no email without a mail service, and keeps a choice that is saved", async () => {
  const { html, form } = await page(false);
  expect(html).toContain(OFF);
  expect(html).not.toContain(NEW);
  expect(html).not.toContain("Send me an email");
  expect(form("task_assigned").match(/type="checkbox"/g), "the bell").toHaveLength(1);
  expect(form("task_assigned")).not.toContain('name="email"');
  expect((await page(false, true)).form("task_assigned")).toContain(
    '<input type="hidden" name="email" value="on"/>',
  );
});
