// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ problem: undefined as string | undefined }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: (_: unknown, start: object) => [
    { ...start, attempt: 1, problem: state.problem },
    () => undefined,
  ],
}));
const { none } = vi.hoisted(() => ({ none: () => undefined }));
vi.mock("../app/vendite/quotes/letter-actions", () => ({
  approveQuoteLetterAction: none,
  closeQuoteLetterSendAction: none,
  decideShareTextAction: none,
  issueQuoteShareAction: none,
  previewQuoteShareAction: none,
  revokeQuoteShareAction: none,
  saveQuoteLetterAction: none,
  sendQuoteLetterAction: none,
}));
vi.mock("../app/vendite/document-actions", () => ({ documentAction: none }));
vi.mock("../app/vendite/quotes/letter-assistant", () => ({ consultLetter: none }));

import { Documents } from "../app/vendite/documents";
import { QuoteLetterShare } from "../app/vendite/quotes/[id]/letter-share";
import { ShareIssueForm } from "../app/vendite/quotes/[id]/share-issue";
import { translator } from "../i18n/translate";

const t = translator("it");
const letter = {
  revision: 1,
  body: "Lettera.",
  hash: "a".repeat(64),
  state: "draft" as const,
  approved: false,
  sent: false,
  canClose: false,
  canWrite: false,
  attempt: null,
};
const share = {
  seconds: 1800,
  maxOpens: 3,
  fields: {} as never,
  live: true,
  asset: null,
  expiresAt: null,
  opensUsed: 0,
  fileName: "document.pdf",
};
const section = (writable: boolean) =>
  renderToStaticMarkup(
    <QuoteLetterShare
      t={t}
      locale="it"
      quoteId="00000000-0000-4000-8000-000000000001"
      letter={{ ...letter, canWrite: writable }}
      share={share}
      texts={[{ original: "Testo", hash: "b".repeat(64), choice: null, corrected: null }]}
      mail={[]}
      writable={writable}
    />,
  );

describe("quote letter and supplier link controls", () => {
  it("shows a reader no write control", () => {
    const reader = section(false);
    expect(reader).not.toMatch(/<button|<textarea|type="radio"/);
    expect(reader).toContain("Lettera.");
    expect(section(true)).toMatch(/<textarea[\s\S]*<button[\s\S]*type="radio"/);
  });

  it.each([
    ["share_field", "share_field"],
    ["share_changed", "share_changed"],
    ["share_undecided", "share_undecided"],
    ["unavailable", "other"],
  ])("says why the document was refused: %s", (code, expected) => {
    state.problem = code;
    const markup = renderToStaticMarkup(
      <ShareIssueForm
        quoteId="q"
        live={false}
        stamp=""
        previewLabel="Anteprima"
        confirmLabel="Genera"
        once="Copia"
        problem="other"
        problems={{
          share_field: "share_field",
          share_changed: "share_changed",
          share_undecided: "share_undecided",
        }}
        catalogueLabel="Catalogo"
        fieldsLabel="Campi"
        fieldName={{}}
      />,
    );
    expect(markup).toContain(`>${expected}</p>`);
  });

  it("lets a send with an unknown outcome be closed on a cancelled order, and nothing else", () => {
    const unknown = (closable: boolean) =>
      renderToStaticMarkup(
        <QuoteLetterShare
          t={t}
          locale="it"
          quoteId="00000000-0000-4000-8000-000000000001"
          letter={{ ...letter, state: "uncertain", canClose: true, attempt: "a" }}
          share={share}
          texts={[]}
          mail={[]}
          writable={false}
          closable={closable}
        />,
      );
    expect(unknown(true)).toContain(t("quotes.letter.closeSent"));
    expect(unknown(true)).toContain(t("quotes.letter.closeNotSent"));
    expect(unknown(true)).not.toContain(t("quotes.letter.approve"));
    expect(unknown(false)).not.toContain(t("quotes.letter.closeSent"));
  });

  it("says that revoking closes links the person may not see, and never how many", () => {
    const page = (it: boolean, links: number, accepted = true) =>
      renderToStaticMarkup(
        <Documents
          quote="q"
          person="p"
          it={it}
          lines={["one"]}
          accepted={accepted}
          list={{
            fiscal: null,
            bound: links > 0,
            active: true,
            orderPreview: false,
            suppliers: ["Joinery"],
            lines: links ? ["one"] : [],
            originals: [],
            links: Array(links).fill({ line: "one", recipient: "Joinery", reference: "r" }),
          }}
        />,
      );
    const revoke = (markup: string) =>
      markup.match(/<form[^>]*><input[^>]*><input[^>]*value="revoke".*?<\/form>/)?.[0];
    // The same words for a person who sees a link and for one who sees none.
    expect(revoke(page(false, 1))).toBe(revoke(page(false, 0)));
    expect(revoke(page(true, 1))).toBe(revoke(page(true, 0)));
    expect(revoke(page(false, 0))).toContain(
      "every link of this quote, including the link of the whole quote and links that you may not see",
    );
    expect(revoke(page(true, 0))).toContain(
      "tutti i link di questo preventivo, anche quello del preventivo intero e quelli che potresti non vedere",
    );
    expect(revoke(page(true, 1))?.replace(/<[^>]*>/g, "")).not.toMatch(/\d/);
    expect(revoke(page(true, 0, false))).toBeUndefined();
  });
});
