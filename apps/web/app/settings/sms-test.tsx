// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useState } from "react";
import { normalizeSmsPhone } from "../../../../plugins/sms/src/phone";
import settingsCopy from "../../../../plugins/sms/views/settings.json";
import type { Locale } from "../../i18n/locale";

export function SmsTest({
  action,
  cost,
  sites,
  locale,
}: {
  action: (data: FormData) => Promise<void>;
  cost: number;
  sites: { id: string; name: string }[];
  locale: Locale;
}) {
  const [raw, setRaw] = useState("");
  const number = normalizeSmsPhone(raw);
  const copy = locale === "it" ? settingsCopy.it : settingsCopy.en;
  return (
    <details open>
      <summary>{copy.sendHeading}</summary>
      <form action={action} className="form">
        <label>
          {copy.site}
          <select name="siteId">
            {sites.map((site) => (
              <option key={site.id} value={site.id}>
                {site.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          {copy.recipient}
          <input
            required
            type="tel"
            name="testPhone"
            value={raw}
            onChange={(event) => setRaw(event.target.value)}
          />
        </label>
        <input type="hidden" name="cost" value={cost} />
        <p data-preview aria-live="polite">
          {number
            ? number.e164 + " · " + copy.estimatedCost + " " + (cost / 100).toFixed(2) + " EUR"
            : raw && copy.invalidPhone}
        </p>
        <button
          disabled={!number}
          className="button button--primary"
          type="submit"
          name="op"
          value="test"
        >
          {copy.send}
        </button>
      </form>
    </details>
  );
}
