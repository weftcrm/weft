// SPDX-License-Identifier: AGPL-3.0-only
import {
  ADDRESS_ID,
  listConnectors,
  listInbound,
  type PersonActor,
  pendingEffects,
} from "@weft/core";
import type { Locale } from "../../i18n/locale";
import { translator } from "../../i18n/translate";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { ConnectorForm, EffectReview } from "./connector-form";

export async function renderConnectors(actor: PersonActor, locale: Locale) {
  const companyId = instanceCompanyId();
  const business = businessPool();
  if (!companyId || !business) return null;
  const t = translator(locale);
  try {
    const items = (await listConnectors({ business, companyId, actor })).filter(
      // The address suggestions have a section of their own while the plugin is on.
      (item) => (item.enabled ? item.plugin !== ADDRESS_ID : item.reference),
    );
    const scope = { business, companyId, actor };
    const pending = await pendingEffects(scope);
    const hooks = items.length
      ? (await listInbound(scope)).filter((item) => item.enabled || item.reference)
      : [];
    if (!items.length && !pending.length) return null;
    return (
      <>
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
          {pending.map((row) => (
            <EffectReview
              key={row.effect}
              effect={row.effect}
              connector={row.plugin + " · " + row.connector}
              started={row.started_at.toISOString()}
              locale={locale}
            />
          ))}
        </section>
        {hooks.length > 0 && (
          <section className="room__section" aria-labelledby="settings-hooks">
            <h2 className="room__heading" id="settings-hooks">
              {t("vault.hooks")}
            </h2>
            {hooks.map((item) => (
              <ConnectorForm key={JSON.stringify(item)} item={item} locale={locale} />
            ))}
          </section>
        )}
      </>
    );
  } catch (error) {
    return error instanceof Error && error.message === "WEFT_VAULT_KEY" ? (
      <p role="alert">WEFT_VAULT_KEY</p>
    ) : null;
  }
}
