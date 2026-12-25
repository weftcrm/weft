// SPDX-License-Identifier: AGPL-3.0-only
// The mails Weft writes (S08: the reset link; S09: the notice of a lock; S24:
// a notification) and their wire form: plain
// text in UTF-8, the body in base64, the subject as an RFC 2047 encoded word.
// Every header value is either fixed here or a bare address checked by the
// settings and the allow-list, so no value can add a header.
import { randomUUID } from "node:crypto";
import type { NotificationLocale } from "../notifications.ts";
import { RESET_LINK_VALID_MINUTES, type ResetMailLocale } from "../password-reset.ts";

/** A mail ready for the driver: one recipient, a subject and a plain-text body. */
export interface OutgoingMail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

const RESET_TEXTS: Record<ResetMailLocale, { subject: string; body: (link: string) => string }> = {
  en: {
    subject: "Reset your Weft password",
    body: (link) =>
      [
        "Someone asked to reset the password of your Weft account.",
        "",
        `To choose a new password, open this link within ${RESET_LINK_VALID_MINUTES} minutes. It works once:`,
        "",
        link,
        "",
        "If you did not ask, ignore this email: your password stays as it is.",
        "",
        "Weft",
      ].join("\n"),
  },
  it: {
    subject: "Cambia la password di Weft",
    body: (link) =>
      [
        "Qualcuno ha chiesto di cambiare la password del tuo account Weft.",
        "",
        `Per scegliere una nuova password apri questo link entro ${RESET_LINK_VALID_MINUTES} minuti. Funziona una volta sola:`,
        "",
        link,
        "",
        "Se non sei stato tu, ignora questa email: la password resta quella di prima.",
        "",
        "Weft",
      ].join("\n"),
  },
};

/** The mail with a reset link, in the language the person used on the page. */
export function passwordResetMail(to: string, locale: ResetMailLocale, link: string): OutgoingMail {
  const texts = RESET_TEXTS[locale];
  return Object.freeze({ to, subject: texts.subject, text: texts.body(link) });
}

/**
 * The notice of a lock (S09), in Italian and English together: it is written
 * when failed attempts lock the account, by whoever sent them, so no language
 * of a page applies. It names the length of the lock and nothing else: no
 * address it was tried from, nothing typed.
 */
export function accountLockedMail(to: string, minutes: number): OutgoingMail {
  if (!Number.isInteger(minutes) || minutes < 1) {
    throw new TypeError("the length of a lock is a whole number of minutes");
  }
  const text = [
    `Ci sono stati troppi tentativi sbagliati di entrare nel tuo account Weft, quindi l'accesso è bloccato per ${minutes} minuti.`,
    "",
    "Se eri tu, aspetta e riprova, oppure chiedi al titolare di sbloccarti. Se non eri tu, avvisa il titolare: la password resta quella di prima.",
    "",
    "---",
    "",
    `There were too many failed attempts to sign in to your Weft account, so signing in is blocked for ${minutes} minutes.`,
    "",
    "If it was you, wait and try again, or ask the owner to unlock you. If it was not you, tell the owner: your password stays as it is.",
    "",
    "Weft",
  ].join("\n");
  return Object.freeze({ to, subject: "Accesso bloccato / Sign-in blocked · Weft", text });
}

const NOTIFICATION_TEXTS: Record<
  NotificationLocale,
  { subject: string; body: (link: string) => string }
> = {
  en: {
    subject: "A task or an appointment was given to you · Weft",
    body: (link) =>
      [
        "A task or an appointment in Weft was given to you.",
        "",
        "Open it in Weft. You may be asked to sign in first:",
        "",
        link,
        "",
        "This email carries no details: Weft shows them only to people who may see them.",
        "",
        "You receive it because you turned on email for the tasks and appointments given to you. You can turn it off in Weft, under Notifications.",
        "",
        "Weft",
      ].join("\n"),
  },
  it: {
    subject: "Ti è stato affidato un compito o un appuntamento · Weft",
    body: (link) =>
      [
        "In Weft ti è stato affidato un compito o un appuntamento.",
        "",
        "Aprilo in Weft. Potrebbe esserti chiesto di entrare prima:",
        "",
        link,
        "",
        "Questa email non contiene dettagli: Weft li mostra solo a chi può vederli.",
        "",
        "La ricevi perché hai attivato le email per i compiti e gli appuntamenti che ti vengono affidati. Puoi disattivarle in Weft, in Notifiche.",
        "",
        "Weft",
      ].join("\n"),
  },
};

/**
 * The email of a notification (S24), in the recipient's language. It names
 * no record value: only the link back to the notification in Weft, where the
 * text is read through the visibility of the record.
 */
export function notificationMail(
  to: string,
  locale: NotificationLocale,
  link: string,
): OutgoingMail {
  const texts = NOTIFICATION_TEXTS[locale];
  return Object.freeze({ to, subject: texts.subject, text: texts.body(link) });
}

/** `text` in base64, in lines of 76 characters. */
function base64Lines(text: string): string {
  return (
    Buffer.from(text, "utf8")
      .toString("base64")
      .match(/.{1,76}/g) ?? []
  ).join("\r\n");
}

/** A header value in UTF-8 as RFC 2047 encoded words of at most 75 characters each. */
function encodedWords(text: string): string {
  const words: string[] = [];
  let chunk = "";
  for (const character of text) {
    const next = chunk + character;
    // 45 bytes of UTF-8 make 60 base64 characters, 72 with the delimiters.
    if (Buffer.byteLength(next, "utf8") > 45) {
      words.push(chunk);
      chunk = character;
    } else {
      chunk = next;
    }
  }
  if (chunk !== "") words.push(chunk);
  return words
    .map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`)
    .join("\r\n ");
}

/** The wire form of `mail` from `from`, and the Message-ID it carries. */
export function renderMail(
  mail: OutgoingMail,
  from: string,
  date: Date = new Date(),
): { messageId: string; data: string } {
  const domain = from.slice(from.lastIndexOf("@") + 1);
  const messageId = `<${randomUUID()}@${domain}>`;
  const headers = [
    `From: Weft <${from}>`,
    `To: <${mail.to}>`,
    `Subject: ${encodedWords(mail.subject)}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
  ];
  const body = base64Lines(mail.text.replace(/\r?\n/g, "\r\n"));
  return { messageId, data: `${headers.join("\r\n")}\r\n\r\n${body}\r\n` };
}
