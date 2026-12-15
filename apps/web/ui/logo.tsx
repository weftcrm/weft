// SPDX-License-Identifier: AGPL-3.0-only
// The logo of Weft (design/identity/logo): the chevron in the company's action
// colour and the word in the text colour, so it follows the theme and the mode.

import { MARK, WORD } from "./logo-paths";

/** The logo, a link's whole content: its name is "Weft". */
export function Logo({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 219 77"
      width="73"
      height="26"
      role="img"
      aria-label="Weft"
      focusable="false"
    >
      <path className="logo__mark" transform="matrix(1 0 0 1 0 0)" d={MARK} />
      <path className="logo__word" transform="matrix(1 0 0 1 65 0)" d={WORD} />
    </svg>
  );
}
