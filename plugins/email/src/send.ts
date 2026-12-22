// SPDX-License-Identifier: AGPL-3.0-only
import { address, header, messageId, parseAttachment } from "./inbound.ts";
export interface Envelope {
  from: string;
  to: string;
  id: string;
  parent: string;
  root: string;
  subject: string;
  body: string;
  attachment?: { name: string; data: string } | null;
}
export function reply(mail: Envelope) {
  const parent = messageId(mail.parent);
  return {
    from: address(mail.from),
    to: address(mail.to),
    messageId: messageId(mail.id),
    inReplyTo: parent,
    references: [...new Set([messageId(mail.root), parent])],
    subject: header(
      (/^re:/i.test(mail.subject) ? mail.subject : "Re: " + mail.subject)
        .slice(0, 998)
        .replace(/[\uD800-\uDFFF]/gu, "�"),
    ),
    body: mail.body,
    attachment: mail.attachment ? parseAttachment(mail.attachment) : null,
  };
}
export type Transport = (mail: ReturnType<typeof reply>) => Promise<boolean>;
