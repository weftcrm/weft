// SPDX-License-Identifier: AGPL-3.0-only
// A local SMTP server for tests and CI, never for real mail: it listens on
// 127.0.0.1 only, keeps what it receives in memory, prints nothing, and goes
// away when the test stops it. CI sends no mail anywhere else. The user and
// password it accepts are made for each stub, in memory.
//
// It speaks just enough SMTP for the driver (src/mail/smtp.ts): EHLO (with AUTH
// PLAIN, without STARTTLS), AUTH PLAIN, MAIL FROM, RCPT TO, DATA, RSET, NOOP and
// QUIT. A test can make it refuse a step, drop the connection, or offer
// STARTTLS and then never finish the TLS handshake, to see what the driver
// reports.
import { randomBytes } from "node:crypto";
import net from "node:net";

/** A message as the stub received it. */
export interface ReceivedMail {
  readonly from: string;
  readonly to: readonly string[];
  /** The message as sent, dot-stuffing undone. */
  readonly data: string;
}

/** How the stub misbehaves, for a test. */
export type StubFault =
  | { readonly at: "auth" | "mail" | "rcpt" | "data" | "message"; readonly reply: number }
  /** Closes the connection after the final dot, without an answer. */
  | { readonly at: "drop-after-message" }
  /**
   * Offers STARTTLS, answers 220 to it, then reads and drops every byte: the TLS
   * handshake never finishes.
   */
  | { readonly at: "starttls-stall" };

export interface SmtpStub {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** Every message accepted so far, oldest first. */
  readonly received: ReceivedMail[];
  /** How many connections were opened. */
  connections(): number;
  /** How many SMTP commands were received, over every connection. */
  commands(): number;
  /** How many connections are waiting in a stalled TLS handshake. */
  stalled(): number;
  /** Makes the next conversations misbehave, or behave again (undefined). */
  setFault(fault: StubFault | undefined): void;
  stop(): Promise<void>;
}

/** The text of a message body: the base64 part decoded, the way a mail client shows it. */
export function mailText(mail: ReceivedMail): string {
  const at = mail.data.indexOf("\r\n\r\n");
  const body = at < 0 ? "" : mail.data.slice(at + 4);
  return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
}

/** Starts a stub on a free port of 127.0.0.1. */
export async function startSmtpStub(): Promise<SmtpStub> {
  const user = `stub-${randomBytes(4).toString("hex")}`;
  const password = randomBytes(16).toString("hex");
  const expectedAuth = Buffer.from(`\0${user}\0${password}`, "utf8").toString("base64");
  const received: ReceivedMail[] = [];
  const sockets = new Set<net.Socket>();
  let fault: StubFault | undefined;
  let opened = 0;
  let commands = 0;
  let stalled = 0;

  const server = net.createServer((socket) => {
    opened++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let buffer = "";
    let authed = false;
    let from: string | undefined;
    let to: string[] = [];
    let data: string[] | undefined;
    let swallowing = false;
    const say = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    const faultAt = (step: string): number | undefined =>
      fault !== undefined && fault.at === step && "reply" in fault ? fault.reply : undefined;

    const line = (text: string) => {
      if (data !== undefined) {
        if (text !== ".") {
          data.push(text.startsWith(".") ? text.slice(1) : text);
          return;
        }
        const message = data.join("\r\n");
        data = undefined;
        if (fault?.at === "drop-after-message") {
          socket.destroy();
          return;
        }
        const refused = faultAt("message");
        if (refused !== undefined) {
          say(`${refused} refused by the stub`);
          return;
        }
        received.push(
          Object.freeze({ from: from ?? "", to: Object.freeze([...to]), data: message }),
        );
        from = undefined;
        to = [];
        say("250 accepted");
        return;
      }
      commands++;
      const verb = text.slice(0, 4).toUpperCase();
      if (verb === "EHLO" || verb === "HELO") {
        say("250-stub.local");
        if (fault?.at === "starttls-stall") say("250-STARTTLS");
        say("250-AUTH PLAIN");
        say("250 8BITMIME");
      } else if (text.toUpperCase() === "STARTTLS" && fault?.at === "starttls-stall") {
        say("220 go ahead");
        swallowing = true;
        stalled++;
        socket.once("close", () => stalled--);
      } else if (text.toUpperCase().startsWith("AUTH PLAIN ")) {
        const refused = faultAt("auth");
        if (refused !== undefined) say(`${refused} refused by the stub`);
        else if (text.slice("AUTH PLAIN ".length) === expectedAuth) {
          authed = true;
          say("235 authenticated");
        } else say("535 wrong credentials");
      } else if (verb === "MAIL") {
        const refused = faultAt("mail");
        if (!authed) say("530 authenticate first");
        else if (refused !== undefined) say(`${refused} refused by the stub`);
        else {
          from = /^MAIL FROM:<([^>]*)>/i.exec(text)?.[1] ?? "";
          say("250 sender ok");
        }
      } else if (verb === "RCPT") {
        const refused = faultAt("rcpt");
        if (from === undefined) say("503 sender first");
        else if (refused !== undefined) say(`${refused} refused by the stub`);
        else {
          to.push(/^RCPT TO:<([^>]*)>/i.exec(text)?.[1] ?? "");
          say("250 recipient ok");
        }
      } else if (verb === "DATA") {
        const refused = faultAt("data");
        if (to.length === 0) say("503 recipient first");
        else if (refused !== undefined) say(`${refused} refused by the stub`);
        else {
          data = [];
          say("354 go on");
        }
      } else if (verb === "RSET") {
        from = undefined;
        to = [];
        say("250 reset");
      } else if (verb === "NOOP") {
        say("250 ok");
      } else if (verb === "QUIT") {
        say("221 bye");
        socket.end();
      } else {
        say("502 not implemented");
      }
    };

    socket.on("data", (chunk) => {
      if (swallowing) return;
      buffer += chunk.toString("latin1");
      let at = buffer.indexOf("\r\n");
      while (at >= 0 && !swallowing) {
        line(buffer.slice(0, at));
        buffer = buffer.slice(at + 2);
        at = buffer.indexOf("\r\n");
      }
    });
    say("220 weft test stub");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the stub has no port");

  return {
    host: "127.0.0.1",
    port: address.port,
    user,
    password,
    received,
    connections: () => opened,
    commands: () => commands,
    stalled: () => stalled,
    setFault(next) {
      fault = next;
    },
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
