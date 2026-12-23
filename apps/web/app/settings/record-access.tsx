// SPDX-License-Identifier: AGPL-3.0-only
import type { RecordAccessReview } from "@weft/core";
import { CATALOGS, type MessageKey, type Translate } from "../../i18n/translate";

const LEVEL = /^(?:owner|[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62})$/;
const MAX_REVIEW = 16_384;

/** Reads a review back from a form or an address. The database still compares it exactly. */
export function readAccessReview(value: unknown): RecordAccessReview | undefined {
  if (typeof value !== "string" || value.length > MAX_REVIEW) return undefined;
  try {
    const { plugin, types } = JSON.parse(value) as RecordAccessReview;
    const changes = Object.values(types);
    if (
      typeof plugin !== "string" ||
      changes.length === 0 ||
      !changes.every((change) => LEVEL.test(change.from) && LEVEL.test(change.to))
    )
      return undefined;
    return { plugin, types };
  } catch {
    return undefined;
  }
}

/** "plugin.reserved" as the Team screen names it, or as declared when it has no name there. */
function permission(t: Translate, level: string): string {
  const keys = level.split(".").map((part) => `settings.team.term.${part}`);
  return keys.every((key) => Object.hasOwn(CATALOGS.en, key))
    ? keys.map((key) => t(key as MessageKey)).join(" · ")
    : level;
}

/** What the owner approves: the plugin, each record type, who reads it now and who will. */
export function RecordAccessApproval({ t, review }: { t: Translate; review: RecordAccessReview }) {
  return (
    <div data-record-access={review.plugin}>
      <p role="status">{t("settings.plugins.access.heading", { plugin: review.plugin })}</p>
      <ul>
        {Object.entries(review.types).map(([type, { from, to }]) => (
          <li key={type}>
            {from === "owner"
              ? t("settings.plugins.access.fromOwner", {
                  type,
                  plugin: review.plugin,
                  to: permission(t, to),
                })
              : t("settings.plugins.access.fromPermission", {
                  type,
                  plugin: review.plugin,
                  from: permission(t, from),
                  to: permission(t, to),
                })}
          </li>
        ))}
      </ul>
      <label>
        <input type="checkbox" name="access" value={JSON.stringify(review)} required />{" "}
        {t("settings.plugins.access.accept", { plugin: review.plugin })}
      </label>
    </div>
  );
}
