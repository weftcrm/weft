// SPDX-License-Identifier: AGPL-3.0-only
// The lines that an open plugin screen proposes for a quote of its contact. Nothing is saved. The
// answer is the address of the page that shows them, or the reason why it does not open. A screen
// that names its proposal with a key gets the quote where the same lines are saved already.
import { randomUUID } from "node:crypto";
import {
  openPluginScreen,
  parseProposal,
  proposalOfKey,
  QuoteHeldError,
  QuoteLineRefusedError,
} from "@weft/core";
import { translator } from "../../../../../../../i18n/translate";
import { sameOrigin } from "../../../../../../../lib/access";
import { authSettings } from "../../../../../../../lib/auth";
import { instanceCompanyId } from "../../../../../../../lib/company";
import { businessPool, pluginHostPool } from "../../../../../../../lib/database";
import { logEvent } from "../../../../../../../lib/log";
import { KEY } from "../../../../../../../lib/plugin-screen/keyed";
import { productionHref } from "../../../../../../../lib/production-fill";
import { lineSentence } from "../../../../../../../lib/quote-line";
import { proposalHref, showProposal } from "../../../../../../../lib/quote-proposal";
import { localeOf } from "../../../../../../../lib/refusal";
import { ForbiddenError, requirePerson } from "../../../../../../../lib/visitor";
import { readBoundedText } from "../../../../../../plugins/read-body";

export const dynamic = "force-dynamic";

const BODY = new RegExp(
  `^\\{"package":"([0-9a-f]{64})"(?:,"key":"(${KEY})","open":(true|false))?,"lines":(\\[.*\\])\\}$`,
  "s",
);

/** `status` is for the screen, `text` for the person, `href` for Weft's page around the screen. */
const reply = (
  status: string,
  code = 200,
  more: { text?: string; href?: string; reason?: string } = {},
) =>
  Response.json(
    { status, ...more },
    { status: code, headers: { "Cache-Control": "private, no-store" } },
  );

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; pluginId: string; screen: string }> },
): Promise<Response> {
  const locale = localeOf(request.headers);
  const unavailable = { text: translator(locale)("quotes.proposal.unavailable") };
  try {
    if (!sameOrigin(request.headers, authSettings().baseURL)) return reply("session", 403);
    const person = await requirePerson(request.headers);
    const pool = businessPool();
    const host = pluginHostPool();
    const company = instanceCompanyId();
    if (!pool || !host || !company) return reply("unavailable", 503, unavailable);
    const [, packageDigest, key, open, written] =
      BODY.exec((await readBoundedText(request, 16_384)) ?? "") ?? [];
    const lines = parseProposal(written);
    if (packageDigest === undefined || !lines) return reply("invalid", 400);
    const { id: contactId, pluginId, screen } = await params;
    const opened = { pluginId, screen, contactId, packageDigest };
    const live = await openPluginScreen(pool, host, company, person, opened);
    if (live.status !== "ok") return reply(live.status);
    // A screen proposes only the kinds of line of its own card.
    if (!lines.every(({ kind }) => Object.hasOwn(live.lines, kind))) return reply("invalid", 400);
    let id: string = randomUUID();
    if (key !== undefined) {
      const named = { pluginId, key, contactId };
      const found = await proposalOfKey(pool, company, person, named, lines);
      if (found.status === "exists") return reply("exists");
      // The lines are the saved ones, with a choice for parts that waited. A person confirms it there.
      if (found.status === "fill")
        return reply("completion", 200, {
          href: productionHref(found.quote.id, found.order, found.fill),
        });
      if (found.status !== "free") {
        if (found.status === "different" && open !== "true") return reply("different");
        return reply("ok", 200, { href: `/vendite/quotes/${found.quote.id}` });
      }
      id = found.id;
    }
    const box = lines.map((line) => ({ ...line, quantity: "1", category: null, discount: "" }));
    const shown = await showProposal(
      pool,
      company,
      person,
      { id, contactId, quoteId: "", discount: "", lines: box },
      locale,
    );
    if ("problem" in shown) return reply("refused", 200, { text: shown.problem });
    const refused = shown.view.lines.find((line) => line.problem);
    if (refused?.problem)
      return reply("refused", 200, {
        text: refused.problem,
        ...(refused.sizeReason && { reason: refused.sizeReason }),
      });
    return reply("ok", 200, { href: proposalHref(contactId, id, lines) });
  } catch (error) {
    if (error instanceof ForbiddenError) return reply("session", 403);
    if (error instanceof QuoteHeldError)
      return reply("refused", 200, { text: translator(locale)("quotes.notice.line_held") });
    if (error instanceof QuoteLineRefusedError)
      return reply("refused", 200, {
        text: lineSentence(translator(locale), error.problem, Number(error.line ?? 1)),
      });
    if ((error as { code?: string } | null)?.code === "42501") return reply("permission_lost");
    logEvent("plugins.unavailable", error);
    return reply("unavailable", 503, unavailable);
  }
}
