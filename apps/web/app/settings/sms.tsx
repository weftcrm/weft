// SPDX-License-Identifier: AGPL-3.0-only
import {
  addSmsOpposition,
  disconnectSms,
  type PersonActor,
  saveSmsSettings,
  saveSmsTemplate,
  sendSmsCode,
  smsView,
  verifySmsCode,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import settingsCopy from "../../../../plugins/sms/views/settings.json";
import type { Locale } from "../../i18n/locale";
import { instanceCompanyId } from "../../lib/company";
import { businessPool } from "../../lib/database";
import { requirePerson } from "../../lib/visitor";

function scope(actor: PersonActor) {
  const business = businessPool();
  const companyId = instanceCompanyId();
  if (!business || !companyId) throw Error("Unavailable");
  return { business, companyId, actor };
}

async function submit(form: FormData) {
  "use server";
  const ctx = scope(await requirePerson(await headers()));
  const op = String(form.get("op") ?? "");
  let status = "error";
  try {
    if (op === "settings") {
      const ok = await saveSmsSettings(ctx, {
        provider: "seven",
        apiKey: String(form.get("apiKey") ?? ""),
        webhookSecret: String(form.get("webhookSecret") ?? ""),
        senderId: String(form.get("senderId") ?? "") || null,
        allowedCountries: String(form.get("countries") ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        dailySpendCapCents: Math.round(Number(form.get("dailyCap") ?? "0") * 100),
        estimatedCostCents: Math.round(Number(form.get("estimatedCost") ?? "0.10") * 100),
        maxPerActorHour: Number(form.get("maxPerActor") ?? "20"),
        maxPerPhoneHour: Number(form.get("maxPerPhone") ?? "3"),
        maxPerSiteHour: Number(form.get("maxPerSite") ?? "50"),
        maxPerCompanyHour: Number(form.get("maxPerCompany") ?? "100"),
        phoneCooldownSeconds: Number(form.get("cooldown") ?? "30"),
        codeTtlSeconds: Number(form.get("codeTtl") ?? "600"),
        maxCodeAttempts: Number(form.get("maxAttempts") ?? "5"),
      });
      status = ok ? "saved" : "error";
    } else if (op === "disconnect") {
      status = (await disconnectSms(ctx)) ? "disconnected" : "error";
    } else if (op === "template") {
      const kind = form.get("kind") === "service_notice" ? "service_notice" : "verification_code";
      const ok = await saveSmsTemplate(ctx, {
        key: String(form.get("key") ?? ""),
        kind,
        body: String(form.get("body") ?? ""),
      });
      status = ok ? "saved" : "error";
    } else if (op === "opposition") {
      const ok = await addSmsOpposition(ctx, String(form.get("phone") ?? ""));
      status = ok ? "saved" : "error";
    } else if (op === "send" || op === "resend") {
      const res = await sendSmsCode(ctx, {
        templateKey: String(form.get("templateKey") ?? ""),
        purpose: "remote_signature",
        targetRef: String(form.get("targetRef") ?? ""),
        phone: String(form.get("phone") ?? ""),
        siteId: String(form.get("siteId") ?? ""),
        customerRequested: true,
      });
      if (!res.ok) status = "error";
      else if (res.status === "uncertain") status = "waiting";
      else status = "sent";
    } else if (op === "verify") {
      const res = await verifySmsCode(ctx, {
        purpose: "remote_signature",
        targetRef: String(form.get("targetRef") ?? ""),
        phone: String(form.get("phone") ?? ""),
        code: String(form.get("code") ?? ""),
      });
      status = res.ok ? "verified" : "verify_failed";
    }
  } catch {
    status = "error";
  }
  redirect(`/settings?sms=${status}#sms`);
}

function statusLabel(status: string, copy: (typeof settingsCopy)["en"]): string {
  switch (status) {
    case "pending":
      return copy.statusPending;
    case "uncertain":
      return copy.statusUncertain;
    case "queued":
      return copy.statusQueued;
    case "sent":
      return copy.statusSent;
    case "delivered":
      return copy.statusDelivered;
    case "failed":
      return copy.statusFailed;
    default:
      return status;
  }
}

export async function Sms(
  actor: PersonActor,
  locale: Locale,
  notice: string | string[] | undefined,
) {
  const view = await smsView(scope(actor)).catch(() => null);
  if (!view) return null;
  const copy = locale === "it" ? settingsCopy.it : settingsCopy.en;
  const code = Array.isArray(notice) ? notice[0] : notice;
  const codeTemplates = view.templates.filter((t) => t.kind === "verification_code");

  return (
    <section id="sms" className="room__section" aria-labelledby="settings-sms">
      <h2 className="room__heading" id="settings-sms">
        {copy.title}
      </h2>
      <p className="room__text">{copy.intro}</p>
      {code === "error" && <p role="alert">{copy.error}</p>}
      {code === "waiting" && <p role="status">{copy.waiting}</p>}
      {code === "verified" && <p role="status">{copy.verified}</p>}
      {code === "verify_failed" && <p role="alert">{copy.verifyFailed}</p>}
      {!view.configured && <p>{copy.off}</p>}
      {view.configured && view.settings && (
        <p>
          {copy.provider}: {copy.providerSeven} · {copy.origin}: https://gateway.seven.io ·{" "}
          {(view.spentTodayCents / 100).toFixed(2)} /{" "}
          {(view.settings.dailySpendCapCents / 100).toFixed(2)} EUR ·{" "}
          {view.settings.allowedCountries.join(", ") || "—"}
        </p>
      )}
      {view.owner && (
        <>
          <details open={!view.configured}>
            <summary>{copy.saveSettings}</summary>
            <form action={submit} className="form">
              <p>/api/connectors/sms</p>
              <label>
                {copy.apiKey}
                <input name="apiKey" type="password" autoComplete="new-password" required />
              </label>
              <label>
                {copy.webhookSecret}
                <input name="webhookSecret" type="password" autoComplete="new-password" required />
              </label>
              <label>
                {copy.sender}
                <input
                  name="senderId"
                  defaultValue={view.settings?.senderId ?? ""}
                  maxLength={16}
                />
              </label>
              <label>
                {copy.countries}
                <input
                  name="countries"
                  defaultValue={view.settings?.allowedCountries.join(",") ?? "IT,SM"}
                  required
                />
              </label>
              <label>
                {copy.dailyCap}
                <input
                  name="dailyCap"
                  type="number"
                  step="0.01"
                  min="0"
                  defaultValue={
                    view.settings ? (view.settings.dailySpendCapCents / 100).toFixed(2) : "5.00"
                  }
                  required
                />
              </label>
              <label>
                {copy.estimatedCost}
                <input
                  name="estimatedCost"
                  type="number"
                  step="0.01"
                  min="0.01"
                  defaultValue={
                    view.settings ? (view.settings.estimatedCostCents / 100).toFixed(2) : "0.10"
                  }
                  required
                />
              </label>
              <label>
                {copy.maxPerActor}
                <input
                  name="maxPerActor"
                  type="number"
                  min="1"
                  max="200"
                  defaultValue={view.settings?.maxPerActorHour ?? 20}
                />
              </label>
              <label>
                {copy.maxPerPhone}
                <input
                  name="maxPerPhone"
                  type="number"
                  min="1"
                  max="20"
                  defaultValue={view.settings?.maxPerPhoneHour ?? 3}
                />
              </label>
              <label>
                {copy.maxPerSite}
                <input
                  name="maxPerSite"
                  type="number"
                  min="1"
                  max="500"
                  defaultValue={view.settings?.maxPerSiteHour ?? 50}
                />
              </label>
              <label>
                {copy.maxPerCompany}
                <input
                  name="maxPerCompany"
                  type="number"
                  min="1"
                  max="1000"
                  defaultValue={view.settings?.maxPerCompanyHour ?? 100}
                />
              </label>
              <input
                type="hidden"
                name="cooldown"
                value={view.settings?.phoneCooldownSeconds ?? 0}
              />
              <label>
                {copy.codeTtl}
                <input
                  name="codeTtl"
                  type="number"
                  min="60"
                  max="1800"
                  defaultValue={view.settings?.codeTtlSeconds ?? 600}
                />
              </label>
              <label>
                {copy.maxAttempts}
                <input
                  name="maxAttempts"
                  type="number"
                  min="1"
                  max="10"
                  defaultValue={view.settings?.maxCodeAttempts ?? 5}
                />
              </label>
              <button type="submit" className="button button--primary" name="op" value="settings">
                {copy.saveSettings}
              </button>
            </form>
            {view.configured && (
              <form action={submit}>
                <button type="submit" className="button" name="op" value="disconnect">
                  {copy.disconnect}
                </button>
              </form>
            )}
          </details>

          <details>
            <summary>{copy.templatesHeading}</summary>
            <ul>
              {view.templates.map((tpl) => (
                <li key={tpl.key}>
                  <code>{tpl.key}</code> ({tpl.kind}): {tpl.body}
                </li>
              ))}
            </ul>
            <form action={submit} className="form">
              <label>
                {copy.templateKey}
                <input name="key" required />
              </label>
              <label>
                {copy.templateKind}
                <select name="kind" defaultValue="verification_code">
                  <option value="verification_code">{copy.kindCode}</option>
                  <option value="service_notice">{copy.kindService}</option>
                </select>
              </label>
              <label>
                {copy.templateBody}
                <input name="body" required />
              </label>
              <button type="submit" className="button" name="op" value="template">
                {copy.saveTemplate}
              </button>
            </form>
          </details>

          <details>
            <summary>{copy.oppositionsHeading}</summary>
            <form action={submit} className="form">
              <label>
                {copy.oppositionPhone}
                <input name="phone" required />
              </label>
              <button type="submit" className="button" name="op" value="opposition">
                {copy.addOpposition}
              </button>
            </form>
          </details>
        </>
      )}

      {view.configured && codeTemplates.length > 0 && view.sites.length > 0 && (
        <details open>
          <summary>{copy.sendHeading}</summary>
          <form action={submit} className="form">
            <label>
              {copy.templateKey}
              <select name="templateKey" defaultValue={codeTemplates[0]?.key}>
                {codeTemplates.map((tpl) => (
                  <option key={tpl.key} value={tpl.key}>
                    {tpl.key}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Site
              <select name="siteId" defaultValue={view.sites[0]?.id}>
                {view.sites.map((site) => (
                  <option key={site.id} value={site.id}>
                    {site.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {copy.recipient}
              <input name="phone" required placeholder="+393401234567" />
            </label>
            <label>
              {copy.targetRef}
              <input name="targetRef" required placeholder="quote:rev-1" />
            </label>
            <button type="submit" className="button button--primary" name="op" value="send">
              {copy.send}
            </button>
            <button type="submit" className="button" name="op" value="resend">
              {copy.resend}
            </button>
          </form>
        </details>
      )}

      {view.deliveries.length > 0 && (
        <ul>
          {view.deliveries.map((d) => (
            <li key={d.id}>
              <code>{d.targetRef}</code> · {d.phoneCountry} ••••{d.phoneLast4 ?? "----"} ·{" "}
              {statusLabel(d.status, copy)}
              {d.errorCode ? ` (${d.errorCode})` : ""}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
