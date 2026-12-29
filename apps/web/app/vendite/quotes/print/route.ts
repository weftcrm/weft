// SPDX-License-Identifier: AGPL-3.0-only
// Downloads one stored PDF of a quote revision (slice S38). The person must be
// signed in and able to read the quote's title and lines; Sales may be off.
// Every refusal is the same answer as a print that is not there. Only
// a generated quote PDF can open inline for comparison. Uploads stay attachments.

import {
  attachmentHeaders,
  downloadPaymentCopy,
  downloadSalesCopy,
  downloadSignedCopy,
  fileRoot,
  openQuotePrintDownload,
  openSignedSheet,
  QuoteTextsMissingError,
} from "@weft/core";
import type { NextRequest } from "next/server";
import { requestLocale, requestTranslator } from "../../../../i18n/request";
import { sameOrigin } from "../../../../lib/access";
import { AuthConfigError, authSettings } from "../../../../lib/auth";
import { instanceCompanyId } from "../../../../lib/company";
import { businessPool } from "../../../../lib/database";
import { rejectFileMethod } from "../../../../lib/files";
import { logEvent } from "../../../../lib/log";
import { ForbiddenError, requirePerson } from "../../../../lib/visitor";

export const dynamic = "force-dynamic";

const NOT_STORE = { "cache-control": "no-store" };
const FORM_CAP = 1_024;

function missing(): Response {
  return new Response("Not found.", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

export async function POST(request: NextRequest): Promise<Response> {
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("quote.failed", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: NOT_STORE });
  }
  const length = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isSafeInteger(length) || length > FORM_CAP) return missing();
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/x-www-form-urlencoded")) return missing();

  let actor: Awaited<ReturnType<typeof requirePerson>>;
  try {
    actor = await requirePerson(request.headers);
  } catch (error) {
    if (error instanceof ForbiddenError) return missing();
    if (error instanceof AuthConfigError) {
      logEvent("quote.failed", error);
      return new Response(null, { status: 503, headers: NOT_STORE });
    }
    logEvent("proxy.session-unchecked", error);
    return new Response(null, { status: 503, headers: NOT_STORE });
  }

  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return missing();

  let form: URLSearchParams;
  try {
    const body = await request.text();
    if (body.length > FORM_CAP) return missing();
    form = new URLSearchParams(body);
  } catch {
    return missing();
  }

  try {
    const preview =
      form.get("open") === "1" &&
      !form.has("payment") &&
      !form.has("history") &&
      !form.has("signed");
    const opened = form.has("payment")
      ? await downloadPaymentCopy(
          pool,
          companyId,
          actor,
          form.get("payment") ?? "",
          form.get("account") ?? "",
          await requestLocale(),
        )
      : form.has("history")
        ? await downloadSalesCopy(
            pool,
            companyId,
            actor,
            form.get("history") ?? "",
            await requestLocale(),
          )
        : form.get("signed") === "1"
          ? await openSignedSheet(pool, companyId, actor, form.get("quote") ?? "")
          : form.get("signed") === "sms"
            ? // Always in the language the customer signed in.
              await downloadSignedCopy(pool, companyId, actor, form.get("quote") ?? "")
            : await openQuotePrintDownload(
                pool,
                companyId,
                actor,
                form.get("quote") ?? "",
                form.get("print") ?? "",
                fileRoot(),
              );
    if (opened === undefined) return missing();
    return new Response(opened.body, {
      status: 200,
      headers: {
        ...attachmentHeaders(
          "mediaType" in opened && typeof opened.mediaType === "string"
            ? opened.mediaType
            : "application/pdf",
          opened.fileName,
        ),
        ...(preview ? { "content-disposition": "inline" } : {}),
        "content-length": String(opened.byteSize),
        "referrer-policy": "no-referrer",
      },
    });
  } catch (error) {
    if (error instanceof QuoteTextsMissingError) {
      const t = await requestTranslator();
      return new Response(t("quotes.notice.missing_texts"), {
        status: 409,
        headers: { ...NOT_STORE, "content-type": "text/plain; charset=utf-8" },
      });
    }
    logEvent("quote.failed", error);
    return missing();
  }
}

export {
  rejectFileMethod as DELETE,
  rejectFileMethod as GET,
  rejectFileMethod as HEAD,
  rejectFileMethod as OPTIONS,
  rejectFileMethod as PATCH,
  rejectFileMethod as PUT,
};
