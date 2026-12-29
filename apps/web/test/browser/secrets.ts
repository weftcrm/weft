// SPDX-License-Identifier: AGPL-3.0-only
// Keeps the key of the authenticator app and the recovery codes (S07) out of
// the browser of a test, so that no screenshot, page snapshot, matcher error or
// report can hold them: the test fetches every page and answer of the app
// itself and hands the browser a copy with those values replaced, keeping the
// originals in its own memory. Used by owner.browser.test.ts, and checked by
// artefact.browser.test.ts with tests that fail as soon as their page opens,
// and with forms answered by a 303, a 307 and a 308.
import type { APIResponse, Page, Route } from "@playwright/test";

/** The key of the app as the enrolment page shows it: 32 base32 letters in groups of four. */
export const KEY = /\b[A-Z2-7]{4}(?: [A-Z2-7]{4}){7}\b/g;
/** The secret in the otpauth:// address of the key. */
export const OTPAUTH_SECRET = /(otpauth:\/\/[^"'\s]*?secret=)([A-Z2-7]+)/g;
/** A recovery code as Weft shows it. */
export const RECOVERY_CODE = /\b[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}\b/g;

/** Why a test fails when its page answers a POST with a 307 or 308: a fixed message, nothing of the request. */
export const REDIRECT_KEEPS_METHOD =
  "maskSecrets: a 307 or 308 redirect of a request other than GET keeps its method and body, which the mask cannot hand to the browser";

/** What the masks took off the pages, in the test's memory only. */
export interface Masked {
  keys: string[];
  codes: string[];
  /** How many answers held recovery codes. */
  codePages: number;
}

export const nothingMasked = (): Masked => ({ keys: [], codes: [], codePages: 0 });

/**
 * `text` with every letter and digit replaced by "_": the same length, and
 * nothing a scan of the artefact or the patterns above could take for a secret.
 */
const hidden = (text: string) => text.replace(/[A-Za-z0-9]/g, "_");

/**
 * Fetches every page and every answer of the app for the browser (a server
 * action that redirects to the second-factor page carries that page too) and
 * hands it over with the key, its address and the recovery codes replaced by
 * "_" of the same length, so the page and its inline data keep their lengths;
 * the originals stay in `masked`. Statuses and cookies pass through unchanged;
 * scripts, styles and images are not touched.
 *
 * Playwright routes only the first request of a redirect chain: the browser
 * would fetch the page a redirect leads to on its own, unmasked (after a form,
 * say). So a page is fetched without following redirects, and a redirect is
 * handed over as a page, with the redirect's cookies, that goes on to its
 * address at once: a new request, masked again. That new request is a GET,
 * which is what the browser itself would send after a 301, 302 or 303, and
 * after any redirect of a GET. A 307 or 308 after a POST (or any other method)
 * keeps the method and the body, which a page cannot do: the test then fails
 * with REDIRECT_KEEPS_METHOD, and the browser gets a page with that message
 * only. An answer to a fetch follows its redirects here, and only the last one
 * is handed over.
 */
export async function maskSecrets(page: Page, masked: Masked): Promise<void> {
  await page.route("**/*", async (route: Route) => {
    if (!["document", "fetch", "xhr"].includes(route.request().resourceType())) {
      await route.continue();
      return;
    }
    const document = route.request().resourceType() === "document";
    let response: APIResponse;
    let bytes: Buffer;
    try {
      response = await route.fetch(document ? { maxRedirects: 0 } : {});
      // Playwright reads the body separately. Closing the context can dispose
      // the response between the two awaits, before the page emits close.
      bytes = await response.body();
    } catch (error) {
      // The separate fetch can outlive a navigation or even the test's page.
      // Never let a cancelled route fall through to an unmasked browser fetch.
      if (
        page.isClosed() ||
        page.context().isClosed() ||
        (error instanceof Error && error.message.endsWith("Response has been disposed")) ||
        route.request().failure()?.errorText === "net::ERR_ABORTED"
      ) {
        await route.abort("aborted");
        return;
      }
      throw error;
    }
    const headers = { ...response.headers() };
    // The body below is decoded; the browser must not decode it again.
    delete headers["content-encoding"];
    delete headers["content-length"];
    const location = headers.location;
    if (document && response.status() >= 300 && response.status() < 400 && location) {
      const method = route.request().method();
      if ([307, 308].includes(response.status()) && method !== "GET" && method !== "HEAD") {
        await route.fulfill({
          status: 500,
          contentType: "text/plain; charset=utf-8",
          body: REDIRECT_KEEPS_METHOD,
        });
        throw new Error(REDIRECT_KEEPS_METHOD);
      }
      const target = new URL(location, route.request().url()).href;
      delete headers.location;
      delete headers["content-security-policy"];
      headers["content-type"] = "text/html; charset=utf-8";
      const go = JSON.stringify(target).replaceAll("<", "\\u003c");
      await route.fulfill({
        status: 200,
        headers,
        body: `<!doctype html><meta charset="utf-8"><script>location.replace(${go})</script>`,
      });
      return;
    }
    const type = headers["content-type"] ?? "";
    if (!/^text\/(html|x-component|plain)/.test(type)) {
      await route.fulfill({ status: response.status(), headers, body: bytes });
      return;
    }
    let codes = false;
    const body = bytes
      .toString("utf8")
      .replace(OTPAUTH_SECRET, (_whole, start: string, secret: string) => start + hidden(secret))
      .replace(KEY, (key) => {
        if (!masked.keys.includes(key)) masked.keys.push(key);
        return hidden(key);
      })
      .replace(RECOVERY_CODE, (code) => {
        codes = true;
        if (!masked.codes.includes(code)) masked.codes.push(code);
        return hidden(code);
      });
    if (codes) masked.codePages++;
    await route.fulfill({ status: response.status(), headers, body });
  });
}

/**
 * How many of the masked values the browser holds: in the HTML of the page or
 * in its accessibility tree (what a page snapshot would write). A count, never
 * the values.
 */
export async function secretsInBrowser(page: Page, masked: Masked): Promise<number> {
  const html = await page.content();
  const tree = await page.locator("body").ariaSnapshot();
  const values = [
    ...masked.keys,
    ...masked.keys.map((key) => key.replaceAll(" ", "")),
    ...masked.codes,
    ...masked.codes.map((code) => code.replaceAll("-", "")),
  ];
  return values.filter((value) => html.includes(value) || tree.includes(value)).length;
}
