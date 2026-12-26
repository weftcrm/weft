// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// WhatsApp on the card of a contact: which numbers open it, when the conversation in Weft comes
// first, and a link that opens also when its trace fails. Every number is invented.
import type { ConversationStart } from "@weft/core";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RecordMenu, WhatsappLink } from "../app/contacts/[id]/record-controls";
import { whatsappHref } from "../lib/contacts";
import { INBOX_PATH, whatsappInbox } from "../lib/conversations";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const CONTACT = "00000000-0000-4000-8000-000000000001";
const HREF = "https://wa.me/390200000000";
const traced = vi.fn();
let root: Root;
let place: HTMLElement;

beforeEach(() => {
  traced.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", traced);
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
  vi.unstubAllGlobals();
});

it("opens WhatsApp only with a number that says its country", () => {
  const phones = (...values: string[]) =>
    whatsappHref(values.map((value) => ({ kind: "phone" as const, value })));
  expect(phones("+39 02 (0000) 00-00")).toBe(HREF);
  expect(phones("0039 02 0000 0000")).toBe(HREF);
  // The first number that can be used, not the first one.
  expect(phones("02 0000 0000", "+39 02 0000 0000")).toBe(HREF);
  for (const value of ["02 0000 0000", "333 123 4567", "+0 1234 5678", "+39 02", "39 02 0000 0000"])
    expect(phones(value), value).toBeNull();
  expect(whatsappHref([{ kind: "email", value: "+390200000000@example.test" }])).toBeNull();
});

it("opens the conversation in Weft when the company has a line for this person", () => {
  type Channel = ConversationStart["channels"][number];
  const line = (more: Partial<Channel>): ConversationStart => ({
    contactId: CONTACT,
    contactName: "Anna",
    channels: [
      {
        channelId: "channel",
        channelKind: "whatsapp_business",
        lineKey: "line",
        channelLabel: "Line",
        phone: null,
        reason: null,
        thread: null,
        ...more,
      },
    ],
  });
  const write = `${INBOX_PATH}?write=${CONTACT}#conversation`;
  expect(whatsappInbox(line({}))).toBe(write);
  // The page of Conversations says why a first message cannot leave.
  for (const reason of ["follow", "opposed", "consent"] as const)
    expect(whatsappInbox(line({ reason })), reason).toBe(write);
  for (const reason of ["off", "line", "phone", "web"] as const)
    expect(whatsappInbox(line({ reason })), reason).toBeNull();
  expect(whatsappInbox(line({ reason: "web", channelKind: "whatsapp_web", thread: "t1" }))).toBe(
    `${INBOX_PATH}?thread=t1#conversation`,
  );
  expect(whatsappInbox(line({ channelKind: "email", thread: "t1" }))).toBeNull();
  expect(whatsappInbox({ ...line({}), channels: [] })).toBeNull();
  expect(whatsappInbox(null)).toBeNull();
});

const link = () => place.querySelector<HTMLAnchorElement>('a[href^="https://wa.me/"]');
/** A click as the browser makes it. True when the browser goes on and opens the link. */
const click = async (type = "click", button = 0) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
  await act(async () => link()?.dispatchEvent(event));
  return !event.defaultPrevented;
};

it("opens at once, without waiting for the trace and also when the trace fails", async () => {
  await act(async () =>
    root.render(
      <WhatsappLink contactId={CONTACT} href={HREF}>
        WhatsApp
      </WhatsappLink>,
    ),
  );
  expect(link()?.target).toBe("_blank");
  expect(link()?.rel).toBe("noopener noreferrer");
  // No answer ever comes, then an error: the link opens each time.
  traced.mockReturnValueOnce(new Promise(() => {}));
  expect(await click()).toBe(true);
  traced.mockRejectedValueOnce(new Error("offline"));
  expect(await click()).toBe(true);
  // The middle button opens it too; the right one only opens the menu of the browser.
  expect(await click("auxclick", 1)).toBe(true);
  expect(await click("auxclick", 2)).toBe(true);
  expect(traced.mock.calls).toEqual(
    Array(3).fill([`/contacts/${CONTACT}/whatsapp`, { method: "POST", keepalive: true }]),
  );
});

const menu = (more: Partial<ComponentProps<typeof RecordMenu>>) =>
  act(async () =>
    root.render(
      <RecordMenu
        label="More"
        status={null}
        edit="Edit"
        prefix={null}
        whatsapp={null}
        give={null}
        plugins="Plugins"
        workspace={{ home: "Home", search: "Search", help: "Help", exit: null }}
        {...more}
      />,
    ),
  );

it("keeps the app in the menu, and says there that the prefix is missing", async () => {
  await menu({});
  expect(place.textContent).not.toMatch(/WhatsApp|prefix/);
  await menu({ whatsapp: { contactId: CONTACT, href: HREF, label: "Open in the WhatsApp app" } });
  const details = place.querySelector("details") as HTMLDetailsElement;
  details.open = true;
  expect(await click()).toBe(true);
  expect(details.open).toBe(false);
  expect(traced).toHaveBeenCalledTimes(1);

  const edit = document.createElement("button");
  edit.id = "open-edit";
  const opened = vi.fn();
  edit.addEventListener("click", opened);
  document.body.append(edit);
  await menu({ prefix: "Add the prefix" });
  const hint = [...place.querySelectorAll("button")].find((one) =>
    one.textContent?.includes("Add the prefix"),
  );
  await act(async () => {
    hint?.click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  expect(opened).toHaveBeenCalledTimes(1);
  expect(traced).toHaveBeenCalledTimes(1);
  edit.remove();
});
