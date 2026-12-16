// SPDX-License-Identifier: AGPL-3.0-only

import {
  ActionDeniedError,
  type ActorHistory,
  AUDIT_REASON_LIMIT,
  contactRelationCursor,
  HistoryInputError,
  searchAuditActor,
} from "@weft/core";
import type { NextRequest } from "next/server";
import { translator } from "../../../i18n/translate";
import { sameOrigin } from "../../../lib/access";
import { authSettings } from "../../../lib/auth";
import { historyContext, maySearchAuditFor } from "../../../lib/history";
import { escapeHtml, localeOf } from "../../../lib/refusal";
import { salesAcceptanceEnabled } from "../../../lib/sales-acceptance";
import { ForbiddenError, requirePerson } from "../../../lib/visitor";
import { STANDALONE_BRAND, STANDALONE_STYLE } from "../../../ui/standalone";
import { historyActionLabel } from "../../history/labels";

export const dynamic = "force-dynamic";
const PATH = "/settings/audit";
const PRIVATE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

function searchPage(request: NextRequest, actor: string, view?: ActorHistory, invalid = false) {
  const locale = localeOf(request.headers);
  const t = translator(locale);
  const esc = escapeHtml;
  const format =
    view === undefined
      ? undefined
      : new Intl.DateTimeFormat(locale, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: view.timeZone,
        });
  const rows = salesAcceptanceEnabled()
    ? view?.rows
    : view?.rows.filter((row) => row.action !== "core.acceptance.changed");
  const result =
    rows === undefined
      ? ""
      : rows.length === 0
        ? `<p>${esc(t("history.audit.empty"))}</p>`
        : `<ul>${rows
            .map(
              (r) =>
                `<li><strong>${esc((r.kind === "plugin" ? historyActionLabel(t, r.action) : undefined) ?? `${r.action}@${r.version}`)}</strong> · ${esc(r.kind)} · ${esc(r.target)} · ${esc(r.outcome)} · <time datetime="${esc(r.occurredAt)}">${esc(format?.format(new Date(r.occurredAt)) ?? "")}</time></li>`,
            )
            .join("")}</ul>`;
  const html = `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(t("history.audit.heading"))} · Weft</title><style>${STANDALONE_STYLE}</style></head><body><main>${STANDALONE_BRAND}
  <a href="/settings">${esc(t("settings.title"))}</a><h1>${esc(t("history.audit.heading"))}</h1>
  ${invalid ? `<p role="alert">${esc(t("history.audit.invalid"))}</p>` : ""}
  <form method="post" action="${PATH}">
  <label>${esc(t("history.audit.actor"))}<input name="actor" value="${esc(actor)}" required></label>
  <label>${esc(t("history.audit.reason"))}<textarea name="reason" maxlength="${AUDIT_REASON_LIMIT}" required></textarea></label>
  <button type="submit">${esc(t("history.audit.search"))}</button>
  ${view?.next ? `<button name="after" value="${esc(view.next)}" type="submit">${esc(t("history.more"))}</button>` : ""}
  </form>${result}</main></body></html>`;
  return new Response(html, {
    status: invalid ? 400 : 200,
    headers: {
      ...PRIVATE,
      // Form navigations retain Origin for the POST check without sending a referrer off-site.
      "referrer-policy": "same-origin",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

async function auditContext(request: NextRequest) {
  const person = await requirePerson(request.headers);
  const context = historyContext();
  if (context === undefined || !(await maySearchAuditFor(person))) throw new ForbiddenError();
  return { ...context, person };
}

function refusal(error: unknown): Response {
  if (error instanceof ForbiddenError || error instanceof ActionDeniedError) {
    return new Response(null, { status: 403, headers: PRIVATE });
  }
  throw error;
}

export async function GET(request: NextRequest) {
  try {
    await auditContext(request);
    return searchPage(
      request,
      contactRelationCursor(request.nextUrl.searchParams.get("actor")) ?? "",
    );
  } catch (error) {
    return refusal(error);
  }
}

async function readForm(request: NextRequest): Promise<URLSearchParams | null> {
  if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded"))
    return null;
  const reader = request.body?.getReader();
  if (reader === undefined) return null;
  let bytes = 0;
  let text = "";
  const decode = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return new URLSearchParams(text + decode.decode());
      bytes += chunk.value.byteLength;
      if (bytes > 4096) {
        await reader.cancel();
        return null;
      }
      text += decode.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: NextRequest) {
  try {
    const { pool, companyId, person } = await auditContext(request);
    if (!sameOrigin(request.headers, authSettings().baseURL)) throw new ForbiddenError();
    const form = await readForm(request);
    if (form === null) return searchPage(request, "", undefined, true);
    const actor = contactRelationCursor(form.get("actor")) ?? "";
    try {
      const result = await searchAuditActor(
        pool,
        companyId,
        person,
        actor,
        form.get("reason"),
        contactRelationCursor(form.get("after")),
      );
      return searchPage(request, actor, result);
    } catch (error) {
      if (error instanceof HistoryInputError) return searchPage(request, actor, undefined, true);
      throw error;
    }
  } catch (error) {
    return refusal(error);
  }
}
