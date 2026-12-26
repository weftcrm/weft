// SPDX-License-Identifier: AGPL-3.0-only
import { domainToASCII } from "node:url";
// The authenticated gateway decodes MIME. Only this allowlist crosses into the inbox.
export function header(value: unknown, pattern: RegExp = /^.+$/) {
  if (
    typeof value !== "string" ||
    value.length > 998 ||
    /[\p{Cc}]/u.test(value) ||
    !pattern.test(value)
  )
    throw new Error("Invalid mail header");
  return value;
}
export function address(value: unknown) {
  const raw = header(value, /^[\p{L}\p{M}\p{N}._+%'!#$&*=/^?`{|}~-]+@[\p{L}\p{M}\p{N}.-]+$/u);
  const [local = "", domain = ""] = raw.split("@");
  return header(local.toLowerCase() + "@" + domainToASCII(domain), /^[^@]+@[a-z0-9.-]+$/);
}
export function messageId(value: unknown) {
  return header(value, /^<[a-zA-Z0-9._+%'!#$&*=/^?`{|}~-]+@[a-zA-Z0-9.-]+>$/);
}
export function parseMail(value: unknown, fallbackId?: string) {
  if (!value || typeof value !== "object") throw new Error("Invalid mail");
  const mail = value as Record<string, unknown>;
  const to = address(mail.to);
  if (mail.kind === "opposition" || mail.kind === "revocation")
    return { kind: mail.kind as "opposition" | "revocation", to, from: address(mail.from) };
  if (mail.kind === "bounce") return { kind: "bounce" as const, to, id: messageId(mail.messageId) };
  if (mail.kind !== "message") throw new Error("Invalid mail");
  let id: string;
  let synthetic = false;
  try {
    id = messageId(mail.messageId);
  } catch {
    id = messageId(fallbackId);
    synthetic = true;
  }
  const body =
    typeof mail.body === "string"
      ? mail.body.replaceAll("\0", "").replace(/[\uD800-\uDFFF]/gu, "�")
      : "";
  const files = mail.attachments ?? [];
  if (!Array.isArray(files)) throw new Error("Invalid files");
  const attachments = [...(mail.attachment == null ? [] : [mail.attachment]), ...files].map(
    inboundFile,
  );
  const refs = Array.isArray(mail.references) ? mail.references : [];
  const parents: string[] = [];
  if (!synthetic)
    for (const ref of [mail.inReplyTo, ...refs.slice(-50).reverse()]) {
      try {
        parents.push(messageId(ref));
      } catch {
        /* Ignore broken historical references. */
      }
    }
  const subject =
    typeof mail.subject === "string"
      ? mail.subject
          .slice(0, 998)
          .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ")
          .replace(/[\uD800-\uDFFF]/gu, "�")
      : "";
  const marker = "\n[…]";
  return {
    kind: "message" as const,
    authenticated: mail.authenticated === true,
    to,
    id,
    from: address(mail.from),
    parents,
    subject,
    body:
      body.length > 10000
        ? body.slice(0, 10000 - marker.length).replace(/[\uD800-\uDFFF]/gu, "�") + marker
        : body,
    attachments,
  };
}
// Validate alphabet, padding and trailing bits without copying a large original.
function base64(data: string) {
  if (!data || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(data)) return false;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (data.indexOf("=") !== (padding ? data.length - padding : -1)) return false;
  const tail = data.slice(-4);
  return Buffer.from(tail, "base64").toString("base64") === tail;
}
function inboundFile(value: unknown) {
  const { name, data } = value as Record<string, unknown>;
  if (typeof data !== "string" || !base64(data)) throw new Error("Invalid attachment");
  const safe =
    typeof name === "string"
      ? name
          .slice(0, 256)
          .replace(/[\uD800-\uDFFF]/gu, "�")
          .replace(/[\p{Cc}\p{Cf}\\/]/gu, "_")
          .replace(/^\.+/, "")
          .trim()
      : "";
  return {
    name: Array.from(safe || "attachment")
      .slice(0, 120)
      .join(""),
    data,
  };
}
export function parseAttachment(value: unknown, maxBase64 = 65536) {
  const { name, data } = value as Record<string, unknown>;
  if (
    typeof data !== "string" ||
    !data ||
    data.length > maxBase64 ||
    Buffer.from(data, "base64").toString("base64") !== data
  )
    throw new Error("Invalid attachment");
  return { name: header(name, /^[\p{L}\p{N}_ -]{1,100}\.[a-zA-Z0-9]{1,12}$/u), data };
}
