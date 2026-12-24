// SPDX-License-Identifier: AGPL-3.0-only
import type { RecordAccessReview } from "@weft/core";
import type { Translate } from "../../i18n/translate";

const MAX_REVIEW = 16_384;

/** Reads a review back from a form. The database compares it whole with the update it runs. */
export function readAccessReview(value: unknown): RecordAccessReview | undefined {
  if (typeof value !== "string" || value.length > MAX_REVIEW) return undefined;
  try {
    const { plugin, installation, revision, digest, operation, types } = JSON.parse(
      value,
    ) as RecordAccessReview;
    const changes = Object.values(types);
    if (
      ![plugin, installation, revision, digest].every((part) => typeof part === "string") ||
      operation !== "update" ||
      changes.length === 0 ||
      !changes.every((change) => change.from === "owner" && change.to === "plugin.reserved")
    )
      return undefined;
    return { plugin, installation, revision, digest, operation, types };
  } catch {
    return undefined;
  }
}

/** What the owner approves: the plugin, each record type and who will read it besides the owner. */
export function RecordAccessApproval({ t, review }: { t: Translate; review: RecordAccessReview }) {
  const value = JSON.stringify(review);
  return (
    // A different review is a different question: its box starts empty.
    <div key={value} data-record-access={review.plugin}>
      <p role="status">{t("settings.plugins.access.heading", { plugin: review.plugin })}</p>
      <ul>
        {Object.keys(review.types).map((type) => (
          <li key={type}>
            {t("settings.plugins.access.fromOwner", {
              type,
              plugin: review.plugin,
              to: `${t("settings.team.term.plugin")} · ${t("settings.team.term.reserved")}`,
            })}
          </li>
        ))}
      </ul>
      <label>
        <input type="checkbox" name="access" value={value} required />{" "}
        {t("settings.plugins.access.accept", { plugin: review.plugin })}
      </label>
    </div>
  );
}
