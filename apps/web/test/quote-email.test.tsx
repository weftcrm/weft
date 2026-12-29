// SPDX-License-Identifier: AGPL-3.0-only
import type { QuoteEmailView } from "@weft/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QuoteEmailSection } from "../app/vendite/quotes/[id]/quote-email";
import { translator } from "../i18n/translate";

const baseView: QuoteEmailView = {
  canSend: true,
  reason: null,
  canConfigureMailbox: true,
  latestSendId: null,
  latestSendStatus: null,
  mailbox: { id: "00000000-0000-4000-8000-000000000001", address: "milano@shop.test" },
  recipients: ["anna@customer.test"],
  print: {
    id: "00000000-0000-4000-8000-000000000002",
    sha256: "a".repeat(64),
    byteSize: 32000,
    language: "it",
    fileName: "2026-0001-r1.pdf",
    mode: "attachment",
  },
  quote: {
    number: "2026-0001",
    revision: 1,
    title: "Preventivo prova",
    companyName: "Bottega Esempio",
    contactName: "Anna Verdi",
  },
  sends: [],
};

describe("QuoteEmailSection", () => {
  it("renders sender, recipient, editable subject/body and PDF attachment info", () => {
    const html = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("en")}
        locale="en"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={baseView}
      />,
    );
    expect(html).toContain("milano@shop.test");
    expect(html).toContain("anna@customer.test");
    expect(html).toContain("2026-0001-r1.pdf");
    expect(html).toContain('name="subject"');
    expect(html).toContain('name="body"');
    expect(html).toContain('name="seenSend"');
    expect(html).toContain('name="seenSendStatus"');
    expect(html).toContain("field field--wide");
    expect(html).toContain("Send by email");
  });

  it("warns before confirmation when the PDF is too large and falls back to a protected link", () => {
    const html = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("it")}
        locale="it"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={{
          ...baseView,
          print: { ...baseView.print!, byteSize: 600_000, mode: "link" },
        }}
      />,
    );
    expect(html).toContain("data-quote-email-link-fallback");
    expect(html).toContain("link protetto");
    expect(html).toContain("512 KiB");
  });

  it("shows a clear message with settings link when no mailbox is connected (no dead button)", () => {
    const html = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("en")}
        locale="en"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={{ ...baseView, canSend: false, reason: "no_mailbox", mailbox: null }}
      />,
    );
    expect(html).toContain("/settings/channels");
    expect(html).toContain("Open channel settings");
    expect(html).not.toContain('type="submit"');
  });

  it("shows uncertain status clearly without a retry button", () => {
    const html = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("en")}
        locale="en"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={{
          ...baseView,
          sends: [
            {
              id: "00000000-0000-4000-8000-000000000099",
              messageId: "00000000-0000-4000-8000-000000000098",
              threadId: "00000000-0000-4000-8000-000000000097",
              printId: baseView.print!.id,
              printSha256: baseView.print!.sha256,
              deliveryMode: "attachment",
              deliveryStatus: "uncertain",
              failureReason: null,
              recipient: "anna@customer.test",
              mailbox: "milano@shop.test",
              subject: "Quote 2026-0001",
              createdAt: "2026-12-26T12:00:00Z",
              canOpenThread: true,
            },
          ],
        }}
      />,
    );
    expect(html).toContain("Uncertain");
    expect(html).toContain('class="form__error"');
    expect(html).toContain("/plugins/com.weft.conversations?thread=");
  });

  it("omits recipient, mailbox, thread id and delivery mode when hidden by permission (date and status only)", () => {
    const html = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("en")}
        locale="en"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={{
          ...baseView,
          canSend: false,
          reason: "denied",
          sends: [
            {
              id: "00000000-0000-4000-8000-000000000099",
              messageId: null,
              threadId: null,
              printId: null,
              printSha256: null,
              deliveryMode: null,
              deliveryStatus: "sent",
              failureReason: null,
              recipient: null,
              mailbox: null,
              subject: null,
              createdAt: "2026-12-26T12:00:00Z",
              canOpenThread: false,
            },
          ],
        }}
      />,
    );
    expect(html).toContain("Sent");
    expect(html).not.toContain("anna@customer.test");
    expect(html).not.toContain("milano@shop.test");
    expect(html).not.toContain("PDF attached");
    expect(html).not.toContain("Open conversation");
  });

  it("shows bounced status and reason (never Not sent) and handed-over reason on reload", () => {
    const bouncedSend = {
      id: "00000000-0000-4000-8000-000000000091",
      messageId: "00000000-0000-4000-8000-000000000092",
      threadId: "00000000-0000-4000-8000-000000000093",
      printId: baseView.print!.id,
      printSha256: baseView.print!.sha256,
      deliveryMode: "attachment" as const,
      deliveryStatus: "failed",
      failureReason: "bounced",
      recipient: "anna@customer.test",
      mailbox: "milano@shop.test",
      subject: "Quote 2026-0001",
      createdAt: "2026-12-26T12:00:00Z",
      canOpenThread: true,
    };
    const handedOverSend = {
      ...bouncedSend,
      id: "00000000-0000-4000-8000-000000000094",
      failureReason: "handed_over",
    };
    const deniedSend = {
      ...bouncedSend,
      id: "00000000-0000-4000-8000-000000000095",
      failureReason: "denied",
    };
    const salesOffSend = {
      ...bouncedSend,
      id: "00000000-0000-4000-8000-000000000096",
      failureReason: "sales_off",
    };

    const enHtml = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("en")}
        locale="en"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={{ ...baseView, sends: [bouncedSend, deniedSend, salesOffSend] }}
      />,
    );
    expect(enHtml).toContain("Bounced");
    expect(enHtml).toContain("The email bounced and could not be delivered.");
    expect(enHtml).toContain("You cannot change that quote.");
    expect(enHtml).toContain("Sales is off, so that quote was not changed.");
    const bouncedOnlyEn = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("en")}
        locale="en"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={{ ...baseView, sends: [bouncedSend] }}
      />,
    );
    expect(bouncedOnlyEn).not.toContain("Not sent");

    const itHtml = renderToStaticMarkup(
      <QuoteEmailSection
        t={translator("it")}
        locale="it"
        quoteId="00000000-0000-4000-8000-000000000010"
        view={{ ...baseView, sends: [bouncedSend, handedOverSend] }}
      />,
    );
    expect(itHtml).toContain("Tornata indietro");
    expect(itHtml).toContain("L’email è tornata indietro e non è stata consegnata.");
    expect(itHtml).toContain("Il contatto è stato passato a un collega prima che l’email partisse");
  });
});
