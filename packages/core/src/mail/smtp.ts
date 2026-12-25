// SPDX-License-Identifier: AGPL-3.0-only
// The one mail driver of Weft (S08, owner choice OC8): a small SMTP client on
// node:net and node:tls, written here instead of taken as a dependency because
// it needs only the few commands below. It knows nothing of jobs or effects
// (src/mail/effects.ts joins the two).
//
// Before every send, for every mail, it checks the recipient against the
// allow-list of exact addresses (settings.ts) and refuses, before it opens any
// connection, an address that is not on it, and every address when the list is
// empty. Then: connect (TLS from the first byte on 465 and 2465; otherwise
// STARTTLS, which it requires unless the server is on this computer), EHLO,
// AUTH PLAIN, MAIL FROM, RCPT TO, DATA, the message, QUIT.
//
// What it reports:
// - the Message-ID it gave the mail, once the server accepted the message
//   (250 after the final dot);
// - MailRefusedError: the recipient is not allowed; nothing was sent;
// - MailNotSentError: the connection, TLS, authentication or a command failed,
//   or the server refused the message, before it accepted it: nothing left;
// - any other error: the message was handed over and the answer is not known
//   (the connection failed, timed out or was aborted after the final dot).
// Errors carry the stage and the reply code only, never the server's text,
// which can repeat addresses, and never a setting.
//
// Every step has a deadline and honours the abort signal: opening the
// connection, each reply, and the TLS handshake after STARTTLS. An abort
// before the connection is open closes it before any command is written.
//
// An answer longer than the limits below closes the connection and counts as
// no answer: the mail was not sent, or, after the final dot, nobody knows.
import net from "node:net";
import tls from "node:tls";
import { type OutgoingMail, renderMail } from "./message.ts";
import { isAllowedRecipient, type MailSettings } from "./settings.ts";

/** The recipient is not on the allow-list. No connection was opened. */
export class MailRefusedError extends Error {
  constructor() {
    super("the recipient is not on the mail allow-list: nothing was sent");
    this.name = "MailRefusedError";
  }
}

/** Where a conversation stopped. */
export type SmtpStage =
  "connect" | "greeting" | "ehlo" | "starttls" | "auth" | "mail" | "rcpt" | "data" | "message";

/** The server did not accept the message: nothing left. */
export class MailNotSentError extends Error {
  readonly stage: SmtpStage;
  /** The reply code of the server, when it answered. */
  readonly replyCode: number | undefined;

  constructor(stage: SmtpStage, replyCode?: number) {
    super(
      replyCode === undefined
        ? `the mail was not sent: the ${stage} step failed`
        : `the mail was not sent: the server answered ${replyCode} at the ${stage} step`,
    );
    this.name = "MailNotSentError";
    this.stage = stage;
    this.replyCode = replyCode;
  }
}

/** The message was handed over and the server's answer is not known. */
export class MailOutcomeUnknownError extends Error {
  constructor() {
    super("the message was handed over and the server's answer was lost");
    this.name = "MailOutcomeUnknownError";
  }
}

export interface SendOptions {
  /** Aborting it closes the connection. */
  readonly signal?: AbortSignal;
}

export interface SmtpDriver {
  /** Sends `mail` and returns its Message-ID once the server accepted it. */
  send(mail: OutgoingMail, options?: SendOptions): Promise<string>;
}

export interface DriverOptions {
  /** Longest wait for one reply of the server. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
  /** Extra trusted certificates (tests of the TLS paths). */
  readonly ca?: string | Buffer;
  /** The name Weft gives itself in EHLO. Defaults to the domain of the sender. */
  readonly clientName?: string;
}

/**
 * The longest line of an answer, with its CRLF. RFC 5321 (4.5.3.1.5) allows
 * 512 bytes: this leaves room for a server that writes eight times as much.
 */
const MAX_LINE_BYTES = 4096;
/** The most lines of one answer. The longest honest one, to EHLO, has a line for each extension. */
const MAX_REPLY_LINES = 100;

interface Reply {
  code: number;
  lines: string[];
}

/** One conversation over one socket, read line by line. */
class Conversation {
  private socket: net.Socket;
  /** Every socket this conversation used, closed together. */
  private readonly sockets: net.Socket[] = [];
  /** Settles a pending TLS handshake when the conversation fails. */
  private interrupt: ((error: Error) => void) | undefined;
  private buffer = "";
  private readonly lines: string[] = [];
  private waiter: ((line: string | Error) => void) | undefined;
  private failure: Error | undefined;
  private readonly timeoutMs: number;

  constructor(socket: net.Socket, timeoutMs: number) {
    this.socket = socket;
    this.sockets.push(socket);
    this.timeoutMs = timeoutMs;
    this.attach(socket);
  }

  private readonly onData = (chunk: Buffer) => {
    this.buffer += chunk.toString("latin1");
    let at = this.buffer.indexOf("\r\n");
    while (at >= 0 && at + 2 <= MAX_LINE_BYTES && this.lines.length < MAX_REPLY_LINES) {
      this.push(this.buffer.slice(0, at));
      this.buffer = this.buffer.slice(at + 2);
      at = this.buffer.indexOf("\r\n");
    }
    if (at < 0 && this.buffer.length < MAX_LINE_BYTES) return;
    // The lines that wait go too: they must not answer for a connection that is closed.
    this.buffer = "";
    this.lines.length = 0;
    this.fail(new Error("the server answered too much"));
    this.close();
  };

  private readonly onEnd = () => this.fail(new Error("the server closed the connection"));
  private readonly onError = () => this.fail(new Error("the connection failed"));

  private attach(socket: net.Socket): void {
    socket.on("data", this.onData);
    socket.on("end", this.onEnd);
    socket.on("close", this.onEnd);
    socket.on("error", this.onError);
  }

  private detach(socket: net.Socket): void {
    socket.off("data", this.onData);
    socket.off("end", this.onEnd);
    socket.off("close", this.onEnd);
    socket.off("error", this.onError);
  }

  private push(line: string): void {
    const waiter = this.waiter;
    if (waiter !== undefined) {
      this.waiter = undefined;
      waiter(line);
    } else {
      this.lines.push(line);
    }
  }

  fail(error: Error): void {
    this.failure ??= error;
    const waiter = this.waiter;
    this.waiter = undefined;
    waiter?.(this.failure);
    const interrupt = this.interrupt;
    this.interrupt = undefined;
    interrupt?.(this.failure);
  }

  private nextLine(): Promise<string> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.failure !== undefined) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        this.socket.destroy();
        reject(new Error("the server did not answer in time"));
      }, this.timeoutMs);
      this.waiter = (line) => {
        clearTimeout(timer);
        if (line instanceof Error) reject(line);
        else resolve(line);
      };
    });
  }

  /** One reply, which may span several lines ("250-..." then "250 ..."). */
  async reply(): Promise<Reply> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.nextLine();
      const code = /^(\d{3})([ -]|$)/.exec(line);
      if (code === null) throw new Error("the server answered something that is not SMTP");
      lines.push(line.slice(4));
      if (code[2] !== "-") return { code: Number(code[1]), lines };
      if (lines.length >= MAX_REPLY_LINES) throw new Error("the server answered too much");
    }
  }

  write(text: string): void {
    this.socket.write(text, "latin1");
  }

  /** Sends one command and reads its reply. */
  async command(line: string): Promise<Reply> {
    this.write(`${line}\r\n`);
    return this.reply();
  }

  /**
   * Moves the conversation onto TLS over the same connection. The handshake has
   * the reply deadline, and a failure of the conversation (an abort) ends it.
   *
   * Nothing read in clear counts after it (RFC 3207, 4.2): a server that already
   * went on, even with a part of a line, is refused before the handshake, and
   * the caller asks again what the server offers.
   */
  async upgrade(options: tls.ConnectionOptions): Promise<void> {
    if (this.failure !== undefined) throw this.failure;
    if (this.buffer !== "" || this.lines.length > 0) {
      throw new Error("the server went on in clear before the TLS handshake");
    }
    const plain = this.socket;
    this.detach(plain);
    // The TLS socket reports the errors of the connection from now on.
    plain.on("error", () => {});
    const secure = tls.connect({ ...options, socket: plain });
    this.sockets.push(secure);
    secure.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
      const settle = (error?: Error) => {
        clearTimeout(timer);
        this.interrupt = undefined;
        secure.off("secureConnect", onReady);
        secure.off("error", onFailure);
        secure.off("close", onClosed);
        if (error === undefined) resolve();
        else {
          this.close();
          reject(error);
        }
      };
      const onReady = () => settle();
      const onFailure = () => settle(new Error("the TLS handshake failed"));
      const onClosed = () => settle(new Error("the connection closed during the TLS handshake"));
      const timer = setTimeout(
        () => settle(new Error("the TLS handshake did not finish in time")),
        this.timeoutMs,
      );
      this.interrupt = settle;
      secure.once("secureConnect", onReady);
      secure.once("error", onFailure);
      secure.once("close", onClosed);
    });
    this.socket = secure;
    this.attach(secure);
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
  }
}

/**
 * Waits for a new connection, plain or TLS, within the reply deadline. Aborting
 * `signal` destroys the socket and rejects, before any command can be written.
 */
function open(
  settings: MailSettings,
  options: DriverOptions,
  signal: AbortSignal | undefined,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("the delivery was aborted"));
      return;
    }
    const socket =
      settings.security === "tls"
        ? tls.connect({
            host: settings.host,
            port: settings.port,
            ...(net.isIP(settings.host) === 0 ? { servername: settings.host } : {}),
            ...(options.ca === undefined ? {} : { ca: options.ca }),
          })
        : net.connect({ host: settings.host, port: settings.port });
    const ready = settings.security === "tls" ? "secureConnect" : "connect";
    const settle = (error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off(ready, onReady);
      socket.off("error", onError);
      if (error === undefined) {
        resolve(socket);
      } else {
        socket.on("error", () => {});
        socket.destroy();
        reject(error);
      }
    };
    const onReady = () => settle();
    const onError = () => settle(new Error("the server could not be reached"));
    const onAbort = () => settle(new Error("the delivery was aborted"));
    const timer = setTimeout(
      () => settle(new Error("the server could not be reached in time")),
      options.replyTimeoutMs ?? 30_000,
    );
    socket.once(ready, onReady);
    socket.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The extensions an EHLO reply announces, in capitals ("STARTTLS", "AUTH PLAIN LOGIN"). */
function extensions(reply: Reply): string[] {
  return reply.lines.slice(1).map((line) => line.trim().toUpperCase());
}

/** The message with every line that starts with a dot doubled (RFC 5321, 4.5.2). */
function dotStuffed(data: string): string {
  return data.replace(/(^|\r\n)\./g, "$1..");
}

/**
 * The SMTP driver for `settings`. Every send checks the allow-list first and
 * opens its own connection.
 */
export function smtpDriver(settings: MailSettings, options: DriverOptions = {}): SmtpDriver {
  const timeoutMs = options.replyTimeoutMs ?? 30_000;
  const clientName = options.clientName ?? settings.from.slice(settings.from.lastIndexOf("@") + 1);
  return Object.freeze({
    async send(mail: OutgoingMail, sendOptions: SendOptions = {}): Promise<string> {
      // The allow-list, before anything else: no connection for a refused address.
      if (!isAllowedRecipient(settings.allowList, mail.to)) throw new MailRefusedError();
      const { messageId, data } = renderMail(mail, settings.from);
      const signal = sendOptions.signal;
      if (signal?.aborted) throw new MailNotSentError("connect");

      let socket: net.Socket;
      try {
        socket = await open(settings, options, signal);
      } catch {
        throw new MailNotSentError("connect");
      }
      // An abort that came while the connection opened: close it, write nothing.
      if (signal?.aborted) {
        socket.destroy();
        throw new MailNotSentError("connect");
      }
      const talk = new Conversation(socket, timeoutMs);
      const abort = () => {
        talk.fail(new Error("the delivery was aborted"));
        talk.close();
      };
      signal?.addEventListener("abort", abort, { once: true });
      let stage: SmtpStage = "greeting";
      // Until the final dot is written, nothing can have been accepted.
      let handedOver = false;
      const expect = (reply: Reply, ...codes: number[]) => {
        if (!codes.includes(reply.code)) throw new MailNotSentError(stage, reply.code);
      };
      try {
        expect(await talk.reply(), 220);
        stage = "ehlo";
        let hello = await talk.command(`EHLO ${clientName}`);
        expect(hello, 250);
        if (settings.security === "starttls") {
          stage = "starttls";
          if (!extensions(hello).includes("STARTTLS")) throw new MailNotSentError(stage);
          expect(await talk.command("STARTTLS"), 220);
          await talk.upgrade({
            host: settings.host,
            ...(net.isIP(settings.host) === 0 ? { servername: settings.host } : {}),
            ...(options.ca === undefined ? {} : { ca: options.ca }),
          });
          stage = "ehlo";
          hello = await talk.command(`EHLO ${clientName}`);
          expect(hello, 250);
        }
        stage = "auth";
        const auth = extensions(hello).find((line) => line.startsWith("AUTH"));
        if (auth === undefined || !auth.split(/[\s=]+/).includes("PLAIN")) {
          throw new MailNotSentError(stage);
        }
        const plain = Buffer.from(`\0${settings.user}\0${settings.password}`, "utf8").toString(
          "base64",
        );
        expect(await talk.command(`AUTH PLAIN ${plain}`), 235);
        stage = "mail";
        expect(await talk.command(`MAIL FROM:<${settings.from}>`), 250);
        stage = "rcpt";
        expect(await talk.command(`RCPT TO:<${mail.to}>`), 250, 251);
        stage = "data";
        expect(await talk.command("DATA"), 354);
        stage = "message";
        handedOver = true;
        talk.write(`${dotStuffed(data)}.\r\n`);
        const accepted = await talk.reply();
        // A refusal after the final dot is still a refusal: nothing was accepted.
        expect(accepted, 250);
        // The message is accepted; QUIT is a courtesy, and its answer changes nothing.
        talk.write("QUIT\r\n");
        return messageId;
      } catch (error) {
        if (error instanceof MailNotSentError) throw error;
        if (handedOver) throw new MailOutcomeUnknownError();
        throw new MailNotSentError(stage);
      } finally {
        signal?.removeEventListener("abort", abort);
        talk.close();
      }
    },
  });
}
