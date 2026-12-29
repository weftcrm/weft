// SPDX-License-Identifier: AGPL-3.0-only
/** What `act.ts open` found at the door of a database. Anything else is an error, not a refusal. */
export type Door =
  | { answer: "opened" }
  | {
      answer: "refused";
      /**
       * "newer": more migrations than the program knows, and no approval. "catalog": with a valid
       * approval, the isolation digest does not match. "grants": it matches, the privileges do not.
       */
      because: "newer" | "catalog" | "grants";
    };
