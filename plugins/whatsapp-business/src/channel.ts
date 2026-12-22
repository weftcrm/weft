// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from "node:crypto";
import view from "../views/templates.json" with { type: "json" };
export const templatePath = view.source + "?fields=" + view.fields.join(",");
export const graph = "https://graph.facebook.com/v26.0";

function object(x: unknown): Record<string, unknown> {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
}
function rows(x: unknown) {
  return Array.isArray(x) ? x.map(object) : [];
}
function id(x: unknown) {
  return typeof x === "string" && x.length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(x) ? x : "";
}
function digits(x: unknown) {
  const s = id(x);
  return /^[1-9]\d{0,19}$/.test(s) ? s : "";
}
function text(x: unknown) {
  if (typeof x !== "string") return "";
  const cleaned = x.replace(/[\p{Cc}\p{Cs}]/gu, (c) => (["\n", "\t", "\r"].includes(c) ? c : "�"));
  return cleaned.length <= 10000
    ? cleaned
    : cleaned.slice(0, 9997).replace(/[\uD800-\uDBFF]$/, "") + "[…]";
}

export type Event = { account: string; line: string; id: string } & (
  | { kind: "receipt"; state: string; correlation: string }
  | {
      kind: "message";
      phone: string;
      user: string;
      time: number;
      parentUser: string;
      mime: string;
      original: string;
      operation: string;
      body: string;
      media: string;
      name: string;
      parent: string;
    }
  | {
      kind: "ignored" | "stop" | "resume";
      parentUser?: string;
      time?: number;
      phone: string;
      user: string;
    }
  | { kind: "unprocessed"; payload: unknown }
);
export function events(input: unknown): Event[] {
  const result: Event[] = [];
  for (const entry of rows(object(input).entry)) {
    const account = digits(entry.id);
    for (const change of rows(entry.changes)) {
      const v = object(change.value),
        line = digits(object(v.metadata).phone_number_id);
      if (change.field !== "messages") {
        const prefs = rows(v.user_preferences);
        for (const pref of prefs.length ? prefs : [v]) {
          result.push({
            account,
            line,
            id: "",
            kind:
              change.field === "user_preferences" && pref.category === "marketing_messages"
                ? pref.value === "stop"
                  ? "stop"
                  : pref.value === "resume" &&
                      pref.detail === "User requested to resume marketing messages" &&
                      /^[1-9]\d{0,9}$/.test(String(pref.timestamp))
                    ? "resume"
                    : "ignored"
                : "ignored",
            time: /^\d{1,10}$/.test(String(pref.timestamp)) ? Number(pref.timestamp) : 0,
            parentUser: id(pref.parent_user_id),
            phone: digits(pref.wa_id) || digits(pref.from),
            user: id(pref.user_id) || id(pref.from_user_id),
          });
        }
        continue;
      }
      if (!account || !line) {
        result.push({ account, line, id: "", kind: "unprocessed", payload: change });
        continue;
      }
      for (const s of rows(v.statuses)) {
        const key = id(s.id),
          state = id(s.status);
        if (rows(s.errors).some((e) => e.code === 131050))
          result.push({
            account,
            line,
            id: key,
            kind: "stop",
            time: /^\d{1,10}$/.test(String(s.timestamp)) ? Number(s.timestamp) : 0,
            phone: digits(s.recipient_id),
            user: id(s.recipient_user_id),
          });
        if (key && ["sent", "delivered", "read", "failed"].includes(state))
          result.push({
            account,
            line,
            id: key,
            kind: "receipt",
            state,
            correlation: id(s.biz_opaque_callback_data),
          });
        else result.push({ account, line, id: key, kind: "ignored", phone: "", user: "" });
      }
      for (const m of rows(v.messages)) {
        const key = id(m.id),
          phone = digits(m.from),
          user = id(m.from_user_id) || id(m.user_id);
        if (!key || !(user || phone)) {
          result.push({ account, line, id: key, kind: "unprocessed", payload: m });
          continue;
        }
        const type = id(m.type),
          part = object(m[type]);
        const time =
          typeof m.timestamp === "string" && /^\d{1,10}$/.test(m.timestamp)
            ? Number(m.timestamp)
            : 0;
        const media = ["audio", "image", "document", "video", "sticker"].includes(type)
          ? digits(part.id)
          : "";
        const original = id(part.original_message_id) || id(m.original_message_id);
        const edited = object(part.message ?? part.new_message);
        let body =
          text(part.body) ||
          text(part.caption) ||
          text(part.text) ||
          text(object(part.button_reply).title) ||
          text(object(part.list_reply).title) ||
          text(part.emoji);
        if (type === "location")
          body =
            "[Posizione] " +
            [part.name, part.address, part.latitude, part.longitude]
              .filter((x) => typeof x === "string" || typeof x === "number")
              .join(" · ");
        if (type === "contacts")
          body =
            "[Contatto] " +
            rows(m.contacts)
              .map((c) =>
                [
                  object(c.name).formatted_name,
                  ...rows(c.phones).map((p) => p.phone),
                  ...rows(c.emails).map((e) => e.email),
                ]
                  .filter(Boolean)
                  .join(" · "),
              )
              .join("\n");
        if (type === "reaction") body = body ? "[Reazione] " + body : "[Reazione rimossa]";
        if (type === "edit")
          body =
            "[Modificato] " +
            (text(object(edited.text).body) ||
              text(object(part.text).body) ||
              text(object(m.text).body) ||
              text(object(edited[id(edited.type)]).caption) ||
              text(edited.caption) ||
              body ||
              "[Messaggio non supportato]");
        if (type === "revoke") body = "[Messaggio eliminato]";
        if (!media && !body)
          body = "[Messaggio non supportato: " + (id(part.type) || type || "?") + "]";
        body = text(body);
        result.push({
          account,
          line,
          id: key,
          kind: "message",
          phone,
          user,
          time,
          body,
          media,
          name: id(part.filename),
          mime: id(part.mime_type),
          original,
          operation: type,
          parentUser:
            id(m.from_parent_user_id) ||
            id(m.parent_user_id) ||
            id(rows(v.contacts).find((c) => c.user_id === user && user)?.parent_user_id),
          parent: id(object(m.context).id),
        });
      }
    }
  }
  return result.length
    ? result
    : [{ account: "", line: "", id: "", kind: "unprocessed", payload: input }];
}

export function approved(input: unknown) {
  return rows(object(input).data).flatMap((t) => {
    const name = id(t.name),
      language = id(t.language);
    if (t.status !== view.filter.status || !/^\w+$/.test(name) || !/^\w+$/.test(language))
      return [];
    return [{ name, language }];
  });
}

export interface TemplateInput {
  name: string;
  language: string;
  revision?: string;
  values?: Record<string, string>;
}
export type TemplatePart = {
  type: "header" | "body" | "button" | "footer";
  pattern: string;
  fields: string[];
  index?: number;
  subtype?: string;
  media?: string;
};
export interface Definition {
  name: string;
  language: string;
  revision: string;
  parts: TemplatePart[];
}
function placeholders(pattern: string) {
  return [...new Set([...pattern.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g)].map((m) => m[1]!))].sort(
    (a, b) => Number(a) - Number(b),
  );
}
export function definitions(input: unknown): Definition[] {
  return rows(object(input).data).flatMap((t) => {
    const identity = approved({ data: [t] })[0];
    if (!identity) return [];
    const parts: TemplatePart[] = [];
    for (const c of rows(t.components)) {
      const type = id(c.type).toLowerCase();
      if (type === "buttons") {
        for (const [index, b] of rows(c.buttons).entries()) {
          const subtype = id(b.type).toLowerCase();
          const pattern = [text(b.text), text(b.url)].filter(Boolean).join(" ");
          const fields = placeholders(pattern);
          if (subtype === "copy_code") fields.push("code");
          if (fields.length && !["url", "copy_code", "quick_reply"].includes(subtype)) return [];
          parts.push({ type: "button", index, subtype, pattern, fields });
        }
      } else if (type === "header" || type === "body" || type === "footer") {
        const pattern = text(c.text);
        const media =
          type === "header" && c.format && c.format !== "TEXT"
            ? id(c.format).toLowerCase()
            : undefined;
        if (media && media !== "document" && media !== "image") return [];
        parts.push({ type, pattern, fields: placeholders(pattern), ...(media ? { media } : {}) });
      } else return [];
    }
    const revision = createHash("sha256")
      .update(JSON.stringify([t.category, t.parameter_format, t.components]))
      .digest("hex");
    return [{ ...identity, revision, parts }];
  });
}
export function compose(
  def: Definition,
  input: TemplateInput,
  media?: { type: string; id: string },
) {
  if (input.revision !== def.revision && (input.revision || def.parts.length))
    throw Error("Template changed");
  if (def.parts.find((p) => p.media)?.media !== media?.type)
    throw Error("Template attachment mismatch");
  const components: unknown[] = [];
  for (const [index, p] of def.parts.entries()) {
    if (p.media && media) {
      components.push({
        type: "header",
        parameters: [{ type: media.type, [media.type]: { id: media.id } }],
      });
      continue;
    }
    if (!p.fields.length) continue;
    const parameters = p.fields.map((key) => {
      const value = text(input.values?.[index + "." + key]).trim();
      if (!value || value.length > 1024 || /[\r\n\t]/.test(value)) throw Error("Invalid parameter");
      if (p.subtype === "copy_code") return { type: "coupon_code", coupon_code: value };
      if (p.subtype === "quick_reply") return { type: "payload", payload: value };
      return { type: "text", text: value, ...(/^\d+$/.test(key) ? {} : { parameter_name: key }) };
    });
    const rendered = p.pattern.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key) =>
      input.values![index + "." + key]!.trim(),
    );
    if (rendered.length > (p.type === "header" ? 60 : p.type === "button" ? 2000 : 1024))
      throw Error("Template too long");
    components.push({
      type: p.type,
      parameters,
      ...(p.type === "button" ? { index: String(p.index), sub_type: p.subtype } : {}),
    });
  }
  return { name: def.name, language: { code: def.language }, components };
}
