// SPDX-License-Identifier: AGPL-3.0-only
// The consent question that a plugin screen asked Weft to open, for Weft's own card. The frame never
// receives anything from here. The card learns whether the question has an answer, and not which
// one: a second person can be looking at it. The database decides again when it makes the request.
import { consentOptions, issueConsent, openPluginScreen, readContactRelations } from "@weft/core";
import { parseBoundedJson } from "@weft/plugin-manifest";
import { authSettings } from "../../../../../../../lib/auth";
import { qrPath } from "../../../../../../../lib/personal-document/link";
import { answerQuestion, reply } from "../../../../../../../lib/plugin-screen/question";

export const dynamic = "force-dynamic";

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const ROLES = ["self", "parent", "soleParent", "guardian"] as const;

type Answerer =
  | { role: "self" }
  | { role: "parent" | "soleParent" | "guardian"; responder: string; birth: string };
interface Asked {
  packageDigest: string;
  purpose: string;
  /** The contact in the second place, when somebody is there. */
  secondId?: string;
  /** Which of the two the question is for. */
  person: "first" | "second";
  /** The names of the relatives, when somebody else answers for a minor. */
  family: boolean;
  /** Who answers. With it Weft makes the request and its QR code. */
  issue?: Answerer & { review: boolean };
}

const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function answererOf(value: Record<string, unknown>): Asked["issue"] | null {
  const { role, review, responder, birth, ...rest } = value;
  const known = ROLES.find((each) => each === role);
  if (!known || typeof review !== "boolean" || Object.keys(rest).length) return null;
  if (known === "self")
    return responder === undefined && birth === undefined ? { role: known, review } : null;
  return typeof responder === "string" &&
    ID.test(responder) &&
    typeof birth === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(birth) &&
    Number.isFinite(Date.parse(birth))
    ? { role: known, review, responder, birth }
    : null;
}

function askedOf(body: string): Asked | null {
  const parsed = parseBoundedJson(body);
  if (!("value" in parsed) || !plain(parsed.value)) return null;
  const { package: packageDigest, purpose, person, second, family, issue, ...rest } = parsed.value;
  if (
    typeof packageDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(packageDigest) ||
    typeof purpose !== "string" ||
    (person !== "first" && person !== "second") ||
    (second !== undefined && (typeof second !== "string" || !ID.test(second))) ||
    (person === "second" && second === undefined) ||
    (family !== undefined && family !== true) ||
    Object.keys(rest).length
  )
    return null;
  const answerer = issue === undefined ? undefined : plain(issue) ? answererOf(issue) : null;
  if (answerer === null) return null;
  return {
    packageDigest,
    purpose,
    person,
    family: family === true,
    ...(second !== undefined && { secondId: second }),
    ...(answerer && { issue: answerer }),
  };
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; pluginId: string; screen: string }> },
): Promise<Response> {
  return answerQuestion(request, 1_024, async ({ person: actor, pool, host, company, body }) => {
    const asked = askedOf(body);
    if (!asked) return reply("missing", 400);
    const { id: contactId, pluginId, screen } = await params;
    const { packageDigest, secondId, purpose, person, issue } = asked;
    const live = await openPluginScreen(pool, host, company, actor, {
      pluginId,
      screen,
      contactId,
      packageDigest,
      ...(secondId !== undefined && { secondId }),
    });
    if (live.status !== "ok") return reply(live.status);
    if (!live.consents.includes(purpose)) return reply("missing");
    const subject = person === "second" ? secondId : contactId;
    // The same list, with the same rights, as the consent questions on the contact page.
    const options = subject ? await consentOptions(pool, company, actor, subject) : [];
    const option = options.find(
      (each) => each.pluginId === pluginId && each.purpose === purpose && each.writable,
    );
    if (!subject || !option) return reply("ok");
    if (issue) {
      const made = await issueConsent(pool, company, actor, {
        ...issue,
        subject,
        plugin: option.plugin,
        purpose,
        channel: "qr",
      });
      return made?.token
        ? reply("ok", 200, {
            code: qrPath(new URL(`/consent#${made.token}`, authSettings().baseURL).href),
          })
        : reply("ok");
    }
    if (asked.family) {
      const { relations = [] } = (await readContactRelations(pool, company, actor, subject)) ?? {};
      return reply("ok", 200, {
        family: relations.flatMap(({ id, name, type }) =>
          type === "family" && name ? [{ id, name }] : [],
        ),
      });
    }
    return reply("ok", 200, {
      question: option.question,
      guardian: option.guardian,
      answered: ["yes", "no", "revoked"].includes(option.status),
    });
  });
}
