// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ problem: undefined as string | undefined }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useActionState: () => [{ attempt: 1, problem: state.problem }, () => undefined],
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
vi.mock("../app/vendite/quotes/letter-assistant", () => ({ consultLetter: none }));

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
});
