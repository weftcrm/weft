// SPDX-License-Identifier: AGPL-3.0-only
import { listConnectors, type PersonActor } from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { ConnectorForm } from "./connector-form";

export async function renderConnectors(actor: PersonActor, locale: Locale) {
  const companyId = instanceCompanyId();
  const business = businessPool();
  if (!companyId || !business) return null;
  const t = translator(locale);
  try {
    const items = (await listConnectors({ business, companyId, actor })).filter(
      (item) => item.enabled || item.reference,
    );
    if (!items.length) return null;
    return (
      <section className="room__section" aria-labelledby="settings-connectors">
        <h2 className="room__heading" id="settings-connectors">
          {t("vault.title")}
        </h2>
        {items.map((item) => (
          <ConnectorForm
            key={JSON.stringify([item.installation, item.connector, item.reference])}
            item={item}
            locale={locale}
          />
        ))}
      </section>
    );
  } catch (error) {
    return error instanceof Error && error.message === "WEFT_VAULT_KEY" ? (
      <p role="alert">WEFT_VAULT_KEY</p>
    ) : null;
  }
}
