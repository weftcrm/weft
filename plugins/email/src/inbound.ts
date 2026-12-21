// SPDX-License-Identifier: AGPL-3.0-only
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
  return header(value, /^[a-zA-Z0-9._+%'!#$&*=/^?`{|}~-]+@[a-zA-Z0-9.-]+$/).toLowerCase();
}
export function messageId(value: unknown) {
  return header(value, /^<[a-zA-Z0-9._+%'!#$&*=/^?`{|}~-]+@[a-zA-Z0-9.-]+>$/);
}
export function parseMail(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("Invalid mail");
  const mail = value as Record<string, unknown>;
  const to = address(mail.to);
  if (mail.kind === "opposition" || mail.kind === "revocation")
    return { kind: mail.kind as "opposition" | "revocation", to, from: address(mail.from) };
  const id = messageId(mail.messageId);
  if (mail.kind === "bounce") return { kind: "bounce" as const, to, id };
  if (mail.kind !== "message" || typeof mail.body !== "string" || mail.body.includes("\0"))
    throw new Error("Invalid mail");
  const files = mail.attachments ?? [];
  if (!Array.isArray(files)) throw new Error("Invalid attachments");
  const attachments = [...(mail.attachment == null ? [] : [mail.attachment]), ...files].map(
    inboundFile,
  );
  if (!mail.body.trim() && !attachments.length) throw new Error("Empty message");
  const refs = mail.references ?? [];
  if (!Array.isArray(refs)) throw new Error("Invalid references");
  const parents = mail.inReplyTo === undefined ? [] : [messageId(mail.inReplyTo)];
  for (const ref of refs.slice(-50).reverse()) {
    try {
      parents.push(messageId(ref));
    } catch {
      /* Ignore broken historical references. */
    }
  }
  const subject = mail.subject ?? "";
  const marker = "\n[…]";
  return {
    kind: "message" as const,
    authenticated: mail.authenticated === true,
    to,
    id,
    from: address(mail.from),
    parents,
    subject: header(typeof subject === "string" ? subject.replaceAll("\t", " ") : subject, /^.*$/),
    body:
      mail.body.length > 10000
        ? mail.body.slice(0, 10000 - marker.length).replace(/[\uD800-\uDBFF]$/u, "") + marker
        : mail.body,
    attachments,
  };
}
function inboundFile(value: unknown) {
  const { name, data } = value as Record<string, unknown>;
  if (typeof data !== "string" || !data || Buffer.from(data, "base64").toString("base64") !== data)
    throw new Error("Invalid attachment");
  const safe =
    typeof name === "string"
      ? name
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
export function parseAttachment(value: unknown) {
  const { name, data } = value as Record<string, unknown>;
  if (
    typeof data !== "string" ||
    !data ||
    data.length > 65536 ||
    Buffer.from(data, "base64").toString("base64") !== data
  )
    throw new Error("Invalid attachment");
  return { name: header(name, /^[\p{L}\p{N}_ -]{1,100}\.[a-zA-Z0-9]{1,12}$/u), data };
}
