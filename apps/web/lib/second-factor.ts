// SPDX-License-Identifier: AGPL-3.0-only
// The three forms of the second-factor page (S07): enrol the code of an
// authenticator app, type its code, or type a recovery code. Each is a plain
// form POST to a route of its own, not a server action, because a restricted
// session may send no server action (lib/access.ts). Only a form from Weft's own
// origin is accepted. Success sends the browser home with the cookie of the new
// session, which replaces the one the step closed; a refusal sends it back to
// the second-factor page with the reason, and changes no session. The codes and
// the ticket are never logged, and never put in an address.
//
// A successful enrolment is the exception: its answer is the one page that
// shows the 10 recovery codes, built here from the reply of the step and never
// cached, with the cookie of the new session and a link home. The codes exist in
// clear only in that answer. Sending the form again, going back or opening any
// page later never shows them: the session that sent the form is closed, and
// nothing stores the codes in clear (packages/core/src/two-factor.ts).
//
// A mistyped code at enrolment keeps the offer: the ticket the form sent goes
// back in a short-lived HttpOnly cookie, only to the second-factor page, which
// shows the same key again, so the person need not add the key to the app
// twice. Any other answer clears it.

import { ENROLMENT_VALID_MINUTES } from "@weft/core";
import { isAPIError } from "better-auth/api";
import { type NextRequest, NextResponse } from "next/server";
import { translator } from "../i18n/translate";
import { STANDALONE_BRAND, STANDALONE_STYLE } from "../ui/standalone";
import { ENROLMENT_PATH, SIGN_IN_PATH, sameOrigin } from "./access";
import { authSettings, type StepForm, type StepReply } from "./auth";
import { afterSignIn, connectionId, connectionPath, DESTINATION_COOKIE } from "./destination";
import { logEvent } from "./log";
import { escapeHtml, localeOf } from "./refusal";

/** Why the second-factor page was shown again; the page knows only these. */
export const SECOND_FACTOR_ERRORS = [
  "ticket",
  "code",
  "locked",
  "blocked",
  "refused",
  "unavailable",
] as const;
export type SecondFactorError = (typeof SECOND_FACTOR_ERRORS)[number];

const NO_STORE = { "cache-control": "no-store" };

/** The cookie that keeps an enrolment offer after a mistyped code. */
export const ENROLMENT_COOKIE = "weft.enrolment";

/** Sets or clears ENROLMENT_COOKIE on `response`. */
function keepOffer(response: NextResponse, origin: string, ticket: string | undefined): void {
  response.cookies.set(ENROLMENT_COOKIE, ticket ?? "", {
    httpOnly: true,
    secure: origin.startsWith("https:"),
    sameSite: "strict",
    path: ENROLMENT_PATH,
    maxAge: ticket === undefined ? 0 : ENROLMENT_VALID_MINUTES * 60,
  });
}

/**
 * The page that shows the recovery codes, once, right after the enrolment
 * succeeded: plain HTML in the visitor's language, with no script, and a link
 * that takes the person home, or to `next` when it is the page of the
 * notification they opened signed out (lib/destination.ts).
 */
export function recoveryCodesPage(
  headers: Headers,
  codes: readonly string[],
  next?: string,
): string {
  const locale = localeOf(headers);
  const t = translator(locale);
  const title = t("twoFactor.codes.title");
  const items = codes.map((code) => `<li>${escapeHtml(code)}</li>`).join("");
  const html =
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${escapeHtml(title)} · Weft</title>` +
    `<style>${STANDALONE_STYLE}</style></head><body><main>${STANDALONE_BRAND}<h1>${escapeHtml(title)}</h1>` +
    `<p>${escapeHtml(t("twoFactor.codes.text"))}</p>` +
    `<ul data-secret="recovery-codes">${items}</ul>` +
    `<p>${escapeHtml(t("twoFactor.codes.warning"))}</p>` +
    `<p><a href="${escapeHtml(afterSignIn(next))}">${escapeHtml(t("twoFactor.codes.continue"))}</a></p></main></body></html>`;
  return html;
}

/** The headers of the page of recovery codes: never cached, no script, no referrer. */
const RECOVERY_CODES_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function field(form: FormData, name: string): string | undefined {
  const value = form.get(name);
  return typeof value === "string" ? value : undefined;
}

/**
 * Handles a POST of one form: `fields` names what it sends, `step` carries it
 * out for the request's session (lib/auth.ts).
 */
export async function handleStep(
  request: NextRequest,
  fields: readonly (keyof StepForm)[],
  step: (headers: Headers, form: StepForm) => Promise<StepReply>,
): Promise<Response> {
  let origin: string;
  try {
    origin = authSettings().baseURL;
  } catch (error) {
    logEvent("two-factor.not-configured", error);
    return new Response(null, { status: 503, headers: NO_STORE });
  }
  if (!sameOrigin(request.headers, origin)) {
    return new Response(null, { status: 403, headers: NO_STORE });
  }
  const enrolling = fields.includes("ticket");
  let ticket: string | undefined;
  let rid: string | undefined;
  const back = (error: SecondFactorError) => {
    const response = NextResponse.redirect(
      new URL(`${ENROLMENT_PATH}?error=${error}${rid ? `&connect=${rid}` : ""}`, origin),
      303,
    );
    response.headers.set("cache-control", "no-store");
    if (enrolling) keepOffer(response, origin, error === "code" ? ticket : undefined);
    return response;
  };

  let form: StepForm;
  try {
    const data = await request.formData();
    rid = connectionId(data.get("connect"));
    const values = Object.fromEntries(fields.map((name) => [name, field(data, name)]));
    if (fields.some((name) => values[name] === undefined)) return back("code");
    form = values as unknown as StepForm;
    ticket = form.ticket;
  } catch {
    return back("code");
  }

  let result: StepReply;
  try {
    result = await step(request.headers, form);
  } catch (error) {
    // No session: sign in first. A session the step is not for (it passed the
    // second factor already): refused. Anything else is a service that cannot
    // answer now.
    if (isAPIError(error) && Number(error.statusCode) === 401) {
      const response = NextResponse.redirect(new URL(SIGN_IN_PATH, origin), 303);
      response.headers.set("cache-control", "no-store");
      return response;
    }
    if (isAPIError(error) && Number(error.statusCode) === 403) return back("refused");
    logEvent("two-factor.unavailable", error);
    return back("unavailable");
  }
  if (result.outcome !== "ok") return back(result.outcome);
  // The page of the notification the person opened signed out, kept by the
  // proxy, or home; used up here.
  const kept = rid ? connectionPath(rid) : request.cookies.get(DESTINATION_COOKIE)?.value;
  const response =
    enrolling && result.recoveryCodes !== undefined
      ? new NextResponse(recoveryCodesPage(request.headers, result.recoveryCodes, kept), {
          status: 200,
          headers: RECOVERY_CODES_HEADERS,
        })
      : NextResponse.redirect(new URL(afterSignIn(kept), origin), 303);
  response.headers.set("cache-control", "no-store");
  if (!rid && kept !== undefined)
    response.cookies.set(DESTINATION_COOKIE, "", { path: "/", maxAge: 0 });
  if (enrolling) keepOffer(response, origin, undefined);
  for (const cookie of result.headers.getSetCookie()) response.headers.append("set-cookie", cookie);
  return response;
}
