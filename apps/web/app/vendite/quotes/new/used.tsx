// SPDX-License-Identifier: AGPL-3.0-only
import type { Locale } from "../../../../i18n/locale";
import { translator } from "../../../../i18n/translate";
import type { UsedProposal } from "../../../../lib/quote-proposal";

/** A proposal is saved once. This takes the place of its box, after a save and at every return. */
export function ProposalUsed({
  locale,
  used: { quote },
  focus,
}: {
  locale: Locale;
  used: UsedProposal;
  /** Takes the focus from the box that was here. */
  focus?: (element: HTMLElement | null) => void;
}) {
  const t = translator(locale);
  return (
    <div className="proposal proposal__used" role="status" tabIndex={-1} ref={focus}>
      <p>
        <strong>{t("quotes.proposal.used")}</strong>
      </p>
      <p>
        {quote ? (
          <>
            {t("quotes.proposal.usedIn")} <a href={quote.href}>{quote.label}</a>
          </>
        ) : (
          t("quotes.proposal.usedHidden")
        )}
      </p>
      <p>{t("quotes.proposal.usedAgain")}</p>
    </div>
  );
}
