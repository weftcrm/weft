// SPDX-License-Identifier: AGPL-3.0-only
// Reusable templates and common quick replies shared across channels (S83).
// Channel-specific approval workflows (such as Meta template approvals) belong
// to the channel plugin (S86) and remain separate from this core layer.

import { CHANNEL_KINDS, type ChannelKind, isChannelKind } from "./channel.ts";

export const TEMPLATE_KINDS = Object.freeze(["template", "quick_reply"] as const);
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];

export const VARIABLE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const SLUG_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;
const PLACEHOLDER_SCAN = /\{\{([^{}]*)\}\}/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: refuse control characters in template fields.
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

export class TemplateInputError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TemplateInputError";
    this.code = code;
  }
}

export interface ConversationTemplate {
  readonly id?: string;
  readonly kind: TemplateKind;
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly variables: readonly string[];
  readonly channels: readonly ChannelKind[];
}

export interface RenderedTemplate {
  readonly text: string;
  readonly missing: readonly string[];
}

/**
 * Extracts unique, validated `{{variable_name}}` placeholders in order of
 * appearance. Rejects unclosed braces, nested braces, or invalid variable names.
 */
export function extractTemplateVariables(body: string): string[] {
  if (typeof body !== "string" || body.trim().length === 0 || body.length > 4000) {
    throw new TemplateInputError("invalid_body", "Template body must be 1..4000 characters.");
  }
  if (CONTROL_CHARS.test(body)) {
    throw new TemplateInputError(
      "invalid_body",
      "Template body cannot contain control characters.",
    );
  }
  const stripped = body.replace(PLACEHOLDER_SCAN, "");
  if (stripped.includes("{{") || stripped.includes("}}")) {
    throw new TemplateInputError("malformed_placeholder", "Unbalanced or nested template braces.");
  }
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const match of body.matchAll(PLACEHOLDER_SCAN)) {
    const raw = (match[1] ?? "").trim();
    if (!VARIABLE_NAME_PATTERN.test(raw)) {
      throw new TemplateInputError(
        "invalid_variable",
        `Invalid template variable "${raw}". Use lowercase letters, digits and underscores.`,
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      ordered.push(raw);
    }
  }
  return ordered;
}

/**
 * Substitutes `{{variable}}` placeholders in a single pass (values containing
 * `{{other}}` are never re-expanded). Missing or blank values are reported in
 * `missing` and kept as placeholders so the sender can complete them.
 */
export function renderTemplate(
  body: string,
  values: Readonly<Record<string, string | undefined>>,
): RenderedTemplate {
  extractTemplateVariables(body);
  const missing = new Set<string>();
  const text = body.replace(PLACEHOLDER_SCAN, (_full, rawName: string) => {
    const name = rawName.trim();
    const rawValue = values[name];
    if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
      missing.add(name);
      return `{{${name}}}`;
    }
    if (CONTROL_CHARS.test(rawValue)) {
      throw new TemplateInputError(
        "invalid_value",
        `Value for "${name}" contains control characters.`,
      );
    }
    return rawValue.trim();
  });
  return Object.freeze({ text, missing: Object.freeze([...missing]) });
}

export function validateTemplateInput(input: {
  kind: unknown;
  slug: unknown;
  title: unknown;
  body: unknown;
  channels?: unknown;
}): ConversationTemplate {
  if (input.kind !== "template" && input.kind !== "quick_reply") {
    throw new TemplateInputError("invalid_kind", "Kind must be template or quick_reply.");
  }
  if (typeof input.slug !== "string" || !SLUG_PATTERN.test(input.slug.trim().toLowerCase())) {
    throw new TemplateInputError("invalid_slug", "Slug must be 2..64 lowercase slug characters.");
  }
  if (
    typeof input.title !== "string" ||
    input.title.trim().length === 0 ||
    input.title.trim().length > 120 ||
    CONTROL_CHARS.test(input.title)
  ) {
    throw new TemplateInputError("invalid_title", "Title must be 1..120 plain characters.");
  }
  const body = typeof input.body === "string" ? input.body.replaceAll("\r\n", "\n").trim() : "";
  const variables = extractTemplateVariables(body);

  let channels: ChannelKind[];
  if (input.channels === undefined) {
    channels = [...CHANNEL_KINDS];
  } else if (Array.isArray(input.channels) && input.channels.length > 0) {
    const unique = new Set<ChannelKind>();
    for (const item of input.channels) {
      if (!isChannelKind(item)) {
        throw new TemplateInputError("invalid_channel", "Unsupported channel in template.");
      }
      unique.add(item);
    }
    channels = [...unique];
  } else {
    throw new TemplateInputError("invalid_channel", "At least one channel must be allowed.");
  }

  return Object.freeze({
    kind: input.kind,
    slug: input.slug.trim().toLowerCase(),
    title: input.title.trim(),
    body,
    variables: Object.freeze(variables),
    channels: Object.freeze(channels),
  });
}

export function filterRepliesForChannel<T extends Pick<ConversationTemplate, "channels" | "kind">>(
  items: readonly T[],
  channel: ChannelKind,
  kind?: TemplateKind,
): T[] {
  return items.filter(
    (item) => item.channels.includes(channel) && (kind === undefined || item.kind === kind),
  );
}

/** Generic starter quick replies usable across email and messaging lines. */
export const DEFAULT_QUICK_REPLIES: readonly ConversationTemplate[] = Object.freeze([
  validateTemplateInput({
    kind: "quick_reply",
    slug: "follow_up",
    title: "Follow-up reply",
    body: "Hello {{contact_name}}, thank you for reaching out. We will follow up on {{topic}} shortly.",
  }),
  validateTemplateInput({
    kind: "template",
    slug: "appointment_confirm",
    title: "Appointment confirmation",
    body: "Hello {{contact_name}}, your appointment on {{appointment_date}} is confirmed.",
  }),
]);
