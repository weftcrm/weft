// SPDX-License-Identifier: AGPL-3.0-only
// S08: the settings of the one mail driver, its allow-list, the reset mail and
// its link, and the SMTP driver against the local stub. No mail leaves this
// computer: the stub listens on 127.0.0.1 and keeps what it receives in memory.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type ClaimedEffect,
  checkLinkBase,
  type EffectGate,
  hashResetToken,
  isAllowedRecipient,
  MailConfigError,
  MailNotSentError,
  MailOutcomeUnknownError,
  MailRefusedError,
  type MailSettings,
  mailAdapter,
  mailFromEnvironment,
  normalizeResetToken,
  passwordResetMail,
  RESET_TOKEN,
  readMailSettings,
  renderMail,
  resetLink,
  resetLinkKey,
  resetToken,
  SMTP_VARIABLES,
  smtpDriver,
} from "../src/index.ts";
import { mailText, type SmtpStub, startSmtpStub } from "../src/testing.ts";

const GIULIA = "giulia@example.test";

/** Settings made for this run: no value here is a real one. */
function environment(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    WEFT_SMTP_HOST: "smtp.example.test",
    WEFT_SMTP_PORT: "587",
    WEFT_SMTP_USER: `user-${randomBytes(6).toString("hex")}`,
    WEFT_SMTP_PASSWORD: randomBytes(18).toString("base64url"),
    WEFT_SMTP_FROM: "noreply@example.test",
    WEFT_MAIL_ALLOWLIST: GIULIA,
    WEFT_BASE_URL: "https://weft.example.test",
    ...overrides,
  };
}

describe("mail settings", () => {
  it("fail at startup naming the missing setting, and print none of the values", () => {
    for (const name of SMTP_VARIABLES) {
      const env = environment({ [name]: undefined });
      let error: unknown;
      try {
        readMailSettings(env);
      } catch (caught) {
        error = caught;
      }
      expect(error, name).toBeInstanceOf(MailConfigError);
      const message = (error as Error).message;
      expect(message, name).toContain(name);
      for (const value of Object.values(env)) {
        if (value !== undefined) expect(message.includes(value), name).toBe(false);
      }
    }
    expect(() => readMailSettings(environment({ WEFT_SMTP_PASSWORD: "" }))).toThrow(
      /WEFT_SMTP_PASSWORD is not set/,
    );
  });

  it("refuse a port, a sender, a line break or an allow-list entry that is not plain", () => {
    for (const port of ["0", "65536", "25x", "-1", " "]) {
      expect(() => readMailSettings(environment({ WEFT_SMTP_PORT: port })), port).toThrow(
        MailConfigError,
      );
    }
    for (const from of ["Weft <noreply@example.test>", "noreply", "a b@example.test"]) {
      expect(() => readMailSettings(environment({ WEFT_SMTP_FROM: from })), from).toThrow(
        /WEFT_SMTP_FROM/,
      );
    }
    expect(() =>
      readMailSettings(environment({ WEFT_SMTP_USER: "user\r\nRCPT TO:<x@y.z>" })),
    ).toThrow(/WEFT_SMTP_USER holds a control character/);
    for (const list of ["Giulia <giulia@example.test>", "giulia@example.test;x@y.z"]) {
      expect(() => readMailSettings(environment({ WEFT_MAIL_ALLOWLIST: list })), list).toThrow(
        /WEFT_MAIL_ALLOWLIST/,
      );
    }
  });

  it("choose TLS on 465 and 2465, STARTTLS elsewhere, and plain text only to this computer", () => {
    expect(readMailSettings(environment({ WEFT_SMTP_PORT: "465" })).security).toBe("tls");
    expect(readMailSettings(environment({ WEFT_SMTP_PORT: "2465" })).security).toBe("tls");
    expect(readMailSettings(environment({ WEFT_SMTP_PORT: "587" })).security).toBe("starttls");
    expect(readMailSettings(environment({ WEFT_SMTP_PORT: "25" })).security).toBe("starttls");
    for (const host of ["127.0.0.1", "::1", "localhost", "LOCALHOST"]) {
      expect(readMailSettings(environment({ WEFT_SMTP_HOST: host })).security, host).toBe("local");
    }
  });

  it("need the sign-in secret in the worker, to write reset links, and never print it", () => {
    const short = randomBytes(12).toString("hex");
    let error: unknown;
    try {
      mailFromEnvironment(environment({ WEFT_AUTH_SECRET: short }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(MailConfigError);
    expect((error as Error).message).toMatch(/WEFT_AUTH_SECRET/);
    expect((error as Error).message.includes(short)).toBe(false);
    const setup = mailFromEnvironment(
      environment({ WEFT_AUTH_SECRET: randomBytes(32).toString("base64url") }),
    );
    expect(setup.settings.allowList).toEqual([GIULIA]);
  });

  it("need the app's address in the worker, to link notifications", () => {
    const secret = randomBytes(32).toString("base64url");
    for (const address of [
      undefined,
      "",
      "weft.example.test",
      "ftp://weft.example.test",
      // The app's own rule (S24, Low 1): http only on this computer, no credentials.
      "http://weft.example.test",
      "https://user:secret@weft.example.test",
    ]) {
      let error: unknown;
      try {
        mailFromEnvironment(environment({ WEFT_AUTH_SECRET: secret, WEFT_BASE_URL: address }));
      } catch (caught) {
        error = caught;
      }
      expect(error, String(address)).toBeInstanceOf(MailConfigError);
      expect((error as Error).message).toMatch(/WEFT_BASE_URL/);
    }
  });
});

describe("mail allow-list", () => {
  it("lets mail go only to an exact entry: case, plus tags, display names and spaces are refused", () => {
    const list = readMailSettings(environment()).allowList;
    expect(isAllowedRecipient(list, GIULIA)).toBe(true);
    for (const address of [
      "Giulia@example.test",
      "giulia@EXAMPLE.test",
      "giulia+reset@example.test",
      "Giulia <giulia@example.test>",
      "<giulia@example.test>",
      " giulia@example.test",
      "giulia@example.test ",
      "giulia@example.test\r\n",
      "giulia@example.test,other@example.test",
      "other@example.test",
      undefined,
    ]) {
      expect(isAllowedRecipient(list, address), String(address)).toBe(false);
    }
  });

  it("refuses every address when the list is empty or missing", () => {
    for (const value of [undefined, "", "  "]) {
      const list = readMailSettings(environment({ WEFT_MAIL_ALLOWLIST: value })).allowList;
      expect(list).toEqual([]);
      expect(isAllowedRecipient(list, GIULIA)).toBe(false);
    }
  });
});

describe("reset links", () => {
  it("derive from the link id a token of 43 base64url characters after wpr_, different for each id and each secret", () => {
    const secret = randomBytes(32).toString("base64url");
    const links = resetLinkKey(secret);
    const id = randomUUID();
    const token = resetToken(links, id);
    expect(RESET_TOKEN.test(token)).toBe(true);
    expect(resetToken(resetLinkKey(secret), id) === token).toBe(true);
    expect(resetToken(links, randomUUID()) === token).toBe(false);
    expect(resetToken(resetLinkKey(randomBytes(32).toString("base64url")), id) === token).toBe(
      false,
    );
    expect(() => resetToken(links, "not-a-uuid")).toThrow(TypeError);
    expect(hashResetToken(token).length, "hash bytes").toBe(32);
    expect(normalizeResetToken(` ${token} `) === token, "trimmed token").toBe(true);
    const nearMisses = [token.slice(0, -1), `${token}A`, token.replace("wpr_", "wpx_"), 42];
    for (const [index, typed] of nearMisses.entries()) {
      expect(normalizeResetToken(typed) === undefined, `near miss ${index}`).toBe(true);
    }
  });

  it("put the token in the fragment of the reset page, which must use https except on this computer", () => {
    const base = checkLinkBase("https://example.test/reset-password");
    expect(
      resetLink(base, "wpr_x") === "https://example.test/reset-password#token=wpr_x",
      "link with the token in the fragment",
    ).toBe(true);
    expect(checkLinkBase("http://localhost:3000/reset-password")).toBe(
      "http://localhost:3000/reset-password",
    );
    for (const bad of [
      "http://example.test/reset-password",
      "https://example.test/reset-password?next=1",
      "https://example.test/reset-password#x",
      "https://user@example.test/reset-password",
      "/reset-password",
    ]) {
      expect(() => checkLinkBase(bad), bad).toThrow(TypeError);
    }
  });
});

describe("reset mail", () => {
  it("is written in English and Italian, with the link, its 30 minutes and its single use", () => {
    const link = "https://example.test/reset-password#token=wpr_example";
    const en = passwordResetMail(GIULIA, "en", link);
    expect(en.subject).toBe("Reset your Weft password");
    expect(en.text.includes(link), "english mail carries the link").toBe(true);
    expect(/30 minutes\. It works once/.test(en.text), "english mail states the limits").toBe(true);
    const italian = passwordResetMail(GIULIA, "it", link);
    expect(italian.subject).toBe("Cambia la password di Weft");
    expect(italian.text.includes(link), "italian mail carries the link").toBe(true);
    expect(
      /30 minuti\. Funziona una volta sola/.test(italian.text),
      "italian mail states the limits",
    ).toBe(true);
  });

  it("goes out as plain UTF-8 text in base64, with an encoded subject and fixed headers", () => {
    const { messageId, data } = renderMail(
      { to: GIULIA, subject: "Cambia la password — è ora", text: "Ciao\nè qui" },
      "noreply@example.test",
      new Date("2026-12-08T10:00:00Z"),
    );
    expect(messageId).toMatch(/^<[0-9a-f-]{36}@example\.test>$/);
    const [head = "", body = ""] = data.split("\r\n\r\n");
    expect(head.split("\r\n")).toEqual([
      "From: Weft <noreply@example.test>",
      `To: <${GIULIA}>`,
      expect.stringMatching(/^Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/),
      "Date: Tue, 08 Dec 2026 10:00:00 +0000",
      `Message-ID: ${messageId}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "Auto-Submitted: auto-generated",
    ]);
    expect(Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8")).toBe("Ciao\r\nè qui");
  });
});

describe("SMTP driver", () => {
  let stub: SmtpStub;
  const settings = (overrides: Partial<MailSettings> = {}): MailSettings => ({
    host: stub.host,
    port: stub.port,
    user: stub.user,
    password: stub.password,
    from: "noreply@example.test",
    allowList: [GIULIA],
    security: "local",
    ...overrides,
  });
  const mail = { to: GIULIA, subject: "Reset your Weft password", text: "Hello\n.\n..dots" };

  beforeAll(async () => {
    stub = await startSmtpStub();
  });
  afterAll(async () => {
    await stub.stop();
  });
  beforeEach(() => {
    stub.setFault(undefined);
    stub.received.length = 0;
  });

  it("sends to the local stub with AUTH PLAIN and returns the Message-ID the stub received", async () => {
    const messageId = await smtpDriver(settings()).send(mail);
    expect(stub.received).toHaveLength(1);
    const [received] = stub.received;
    expect(received?.from).toBe("noreply@example.test");
    expect(received?.to).toEqual([GIULIA]);
    expect(received?.data.includes(`Message-ID: ${messageId}`), "message id header").toBe(true);
    expect(received !== undefined && mailText(received) === "Hello\r\n.\r\n..dots", "body").toBe(
      true,
    );
  });

  it("checks the allow-list before it connects, for every send", async () => {
    const before = stub.connections();
    for (const to of ["Giulia@example.test", "giulia+x@example.test", "other@x.test"]) {
      await expect(smtpDriver(settings()).send({ ...mail, to }), to).rejects.toBeInstanceOf(
        MailRefusedError,
      );
    }
    await expect(smtpDriver(settings({ allowList: [] })).send(mail)).rejects.toBeInstanceOf(
      MailRefusedError,
    );
    expect(stub.connections()).toBe(before);
    expect(stub.received).toEqual([]);
  });

  it("reports a refusal at each step as not sent, and a lost answer after the message as unknown", async () => {
    for (const at of ["auth", "mail", "rcpt", "data", "message"] as const) {
      stub.setFault({ at, reply: 554 });
      const error = await smtpDriver(settings())
        .send(mail)
        .catch((caught: unknown) => caught);
      expect(error, at).toBeInstanceOf(MailNotSentError);
      expect((error as MailNotSentError).stage, at).toBe(at);
      expect((error as MailNotSentError).replyCode, at).toBe(554);
    }
    const wrong = await smtpDriver(settings({ password: "not-the-password" }))
      .send(mail)
      .catch((caught: unknown) => caught);
    expect(wrong).toBeInstanceOf(MailNotSentError);
    expect((wrong as Error).message.includes("not-the-password")).toBe(false);
    stub.setFault({ at: "drop-after-message" });
    await expect(smtpDriver(settings()).send(mail)).rejects.toBeInstanceOf(MailOutcomeUnknownError);
    expect(stub.received).toEqual([]);
  });

  it("refuses to authenticate in clear to a server that offers no STARTTLS", async () => {
    const error = await smtpDriver(settings({ security: "starttls" }))
      .send(mail)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MailNotSentError);
    expect((error as MailNotSentError).stage).toBe("starttls");
    expect(stub.received).toEqual([]);
  });

  it("reports a server that cannot be reached, or a delivery already aborted, as not sent", async () => {
    const closed = await startSmtpStub();
    const port = closed.port;
    await closed.stop();
    await expect(smtpDriver(settings({ port })).send(mail)).rejects.toMatchObject({
      name: "MailNotSentError",
      stage: "connect",
    });
    await expect(
      smtpDriver(settings()).send(mail, { signal: AbortSignal.abort() }),
    ).rejects.toBeInstanceOf(MailNotSentError);
    expect(stub.received).toEqual([]);
  });

  it("writes no command when the delivery is aborted while the connection opens", async () => {
    const before = stub.commands();
    const controller = new AbortController();
    // send() starts connecting before it yields; the abort lands before the socket is open.
    const sending = smtpDriver(settings()).send(mail, { signal: controller.signal });
    controller.abort();
    const error = await sending.catch((caught: unknown) => caught);
    expect(
      error instanceof MailNotSentError && error.stage === "connect",
      "not sent, at the connect step",
    ).toBe(true);
    // Leave the stub time to read anything the driver might still write.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stub.commands() - before, "commands the stub received").toBe(0);
    expect(stub.received.length, "messages").toBe(0);
  });

  it("ends a TLS handshake that stalls after STARTTLS at the reply deadline, and at once on abort", async () => {
    stub.setFault({ at: "starttls-stall" });
    const deadline = 300;
    const started = Date.now();
    const late = await smtpDriver(settings({ security: "starttls" }), { replyTimeoutMs: deadline })
      .send(mail)
      .catch((caught: unknown) => caught);
    expect(
      late instanceof MailNotSentError && late.stage === "starttls",
      "not sent, at the starttls step",
    ).toBe(true);
    expect(Date.now() - started < deadline * 4, "settled near the deadline").toBe(true);
    await waitFor(() => stub.stalled() === 0);

    const controller = new AbortController();
    const sending = smtpDriver(settings({ security: "starttls" }), { replyTimeoutMs: 60_000 })
      .send(mail, { signal: controller.signal })
      .catch((caught: unknown) => caught);
    await waitFor(() => stub.stalled() > 0);
    const abortedAt = Date.now();
    controller.abort();
    const aborted = await sending;
    expect(
      aborted instanceof MailNotSentError && aborted.stage === "starttls",
      "aborted, at the starttls step",
    ).toBe(true);
    expect(Date.now() - abortedAt < 1_000, "settled on abort").toBe(true);
    await waitFor(() => stub.stalled() === 0);
    expect(stub.received.length, "messages").toBe(0);
  });
});

describe("SMTP answers that are too long", () => {
  const mail = { to: GIULIA, subject: "Example", text: "Hello" };
  // The steps in their order, each with the code that lets the driver go on.
  const steps = {
    greeting: "220",
    ehlo: "250",
    auth: "235",
    mail: "250",
    rcpt: "250",
    data: "354",
    message: "250",
  } as const;
  type Step = keyof typeof steps;
  const ordinary = (code: string) => `${code}-example\r\n${code} AUTH PLAIN\r\n`;
  /** Sends one mail to a server that gives `answer` at `step` and an ordinary answer elsewhere. */
  async function send(step: Step, answer: { text: string; again?: boolean }) {
    let messages = 0;
    let closed: Promise<unknown> = Promise.resolve();
    const server = net.createServer((socket) => {
      const rest = Object.entries(steps);
      let input = "";
      closed = new Promise((resolve) => socket.on("close", resolve));
      socket.on("error", () => {});
      const say = () => {
        const [name, code] = rest.shift() ?? [];
        if (name !== step) {
          if (code) socket.write(ordinary(code));
          return;
        }
        const more = () => {
          while (!socket.destroyed && socket.write(answer.text));
        };
        if (answer.again) socket.on("drain", more);
        if (answer.again) more();
        else socket.write(answer.text);
      };
      socket.on("data", (chunk) => {
        input += chunk.toString("latin1");
        const message = rest[0]?.[0] === "message";
        if (!input.endsWith(message ? "\r\n.\r\n" : "\r\n")) return;
        input = "";
        if (message) messages++;
        say();
      });
      say();
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    const { port } = server.address() as net.AddressInfo;
    try {
      const result = await smtpDriver({
        host: "127.0.0.1",
        port,
        user: "example",
        password: randomUUID(),
        from: "noreply@example.test",
        allowList: [GIULIA],
        security: "local",
      })
        .send(mail)
        .catch((error: unknown) => error);
      await closed;
      return { result, messages };
    } finally {
      server.close();
    }
  }

  // The driver waits 30 seconds for a silent server: these tests end long before.
  it.each(Object.keys(steps) as Step[])("end the conversation at once: %s", async (step) => {
    const code = steps[step];
    for (const [name, text] of [
      ["a line without an end", `${code} ${"x".repeat(65_536)}`],
      ["an answer without an end", `${code}-x\r\n`.repeat(8192)],
    ] as const) {
      const { result, messages } = await send(step, { text, again: true });
      if (step === "message") {
        // The server has the message and may have accepted it.
        expect(result, name).toBeInstanceOf(MailOutcomeUnknownError);
        expect(messages, name).toBe(1);
      } else {
        expect(result, name).toBeInstanceOf(MailNotSentError);
        expect(result, name).toMatchObject({ stage: step, replyCode: undefined });
        expect(messages, name).toBe(0);
      }
    }
  });

  it("are longer than 4,096 bytes in a line or 100 lines", async () => {
    const line = (bytes: number) => `250-${"x".repeat(bytes - 6)}\r\n`;
    const answer = (lines: number, bytes: number) =>
      `${line(bytes)}${"250-x\r\n".repeat(lines - 2)}250 AUTH PLAIN\r\n`;
    const sent = await send("ehlo", { text: answer(100, 4096) });
    expect(sent.result, "the longest answer").toMatch(/^<.+@example\.test>$/);
    expect(sent.messages).toBe(1);
    for (const text of [answer(101, 4096), answer(100, 4097)]) {
      const { result } = await send("ehlo", { text });
      expect(result).toBeInstanceOf(MailNotSentError);
      expect(result).toMatchObject({ stage: "ehlo", replyCode: undefined });
    }
  });

  it("never count as sent because of the lines that came before", async () => {
    const codes = Object.values(steps).map(ordinary);
    const flood = "250 ok\r\n".repeat(200);
    const early = await send("greeting", { text: codes.join("") + flood });
    expect(early.result).toBeInstanceOf(MailNotSentError);
    expect(early.messages).toBe(0);
    const late = await send("message", { text: `250-one\r\n250 two\r\n${flood}` });
    expect(late.result).toBeInstanceOf(MailOutcomeUnknownError);
    expect(late.messages).toBe(1);
  });
});

describe("SMTP with STARTTLS", () => {
  let key: Buffer;
  let cert: Buffer;
  beforeAll(() => {
    // A certificate for this run only: no key is in the repository.
    const folder = mkdtempSync(join(tmpdir(), "weft-mail-"));
    try {
      const [keyout, out] = [join(folder, "key.pem"), join(folder, "cert.pem")];
      execFileSync(
        "openssl",
        [
          ..."req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1".split(" "),
          ..."-subj /CN=localhost -addext subjectAltName=IP:127.0.0.1".split(" "),
          ...["-keyout", keyout, "-out", out],
        ],
        { stdio: "ignore" },
      );
      key = readFileSync(keyout);
      cert = readFileSync(out);
    } finally {
      rmSync(folder, { recursive: true });
    }
  });

  /**
   * Sends one mail to a server that offers `clear` before TLS and `secure` inside it, and writes
   * `early` in clear after its answer to STARTTLS, together with it or a moment later.
   */
  async function send({ clear = "AUTH PLAIN", secure = "AUTH PLAIN", early = "", later = false }) {
    const heard = { clear: "", secure: "" };
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.write("220 example\r\n");
      const inClear = (chunk: Buffer) => {
        heard.clear += chunk;
        if (!heard.clear.endsWith("STARTTLS\r\n")) {
          socket.write(`250-example\r\n250-${clear}\r\n250 STARTTLS\r\n`);
          return;
        }
        socket.off("data", inClear);
        socket.write(`220 go on\r\n${later ? "" : early}`);
        if (later) {
          // This server never starts TLS: Node cannot write in clear under a TLS socket.
          setTimeout(() => socket.write(early), 20);
          return;
        }
        const inside = new tls.TLSSocket(socket, { isServer: true, key, cert });
        inside.on("error", () => {});
        let message = false;
        inside.on("data", (part: Buffer) => {
          heard.secure += part;
          if (message && !heard.secure.endsWith("\r\n.\r\n")) return;
          const command = message ? "" : `${part}`.slice(0, 4);
          message = command === "DATA";
          if (command === "EHLO") inside.write(`250-example\r\n250 ${secure}\r\n`);
          else if (command === "AUTH") inside.write("235 ok\r\n");
          else inside.write(message ? "354 ok\r\n" : "250 ok\r\n");
        });
      };
      socket.on("data", inClear);
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    const { port } = server.address() as net.AddressInfo;
    try {
      const result = await smtpDriver(
        {
          host: "127.0.0.1",
          port,
          user: "example",
          password: randomUUID(),
          from: "noreply@example.test",
          allowList: [GIULIA],
          security: "starttls",
        },
        { ca: cert, replyTimeoutMs: 3000 },
      )
        .send({ to: GIULIA, subject: "Example", text: "Hello" })
        .catch((error: unknown) => error);
      return { result, heard };
    } finally {
      server.close();
    }
  }

  it("sends the credentials and the mail inside TLS only", async () => {
    const { result, heard } = await send({});
    expect(result).toMatch(/^<.+@example\.test>$/);
    expect(heard.clear).toBe("EHLO example.test\r\nSTARTTLS\r\n");
    expect(heard.secure).toMatch(/^EHLO example\.test\r\nAUTH PLAIN /);
    expect(heard.secure).toContain(`Message-ID: ${result}`);
  });

  it("refuses a server that goes on in clear before the handshake", async () => {
    for (const [name, early, later] of [
      ["a line", "250 ok\r\n", false],
      ["a part of a line", "25", false],
      ["the end of a line", "\r", false],
      ["a line that comes later", "250 ok\r\n", true],
    ] as const) {
      const { result, heard } = await send({ early, later });
      expect(result, name).toBeInstanceOf(MailNotSentError);
      expect(result, name).toMatchObject({ stage: "starttls", replyCode: undefined });
      expect(heard.secure, name).toBe("");
    }
  });

  it("believes only what the server offers inside TLS", async () => {
    const lost = await send({ secure: "8BITMIME" });
    expect(lost.result).toBeInstanceOf(MailNotSentError);
    expect(lost.result).toMatchObject({ stage: "auth", replyCode: undefined });
    expect(lost.heard.secure).toBe("EHLO example.test\r\n");
    expect((await send({ clear: "8BITMIME" })).result).toMatch(/^<.+@example\.test>$/);
  });
});

/** Waits, up to two seconds, until `done` holds. */
async function waitFor(done: () => boolean): Promise<void> {
  const until = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() > until) throw new Error("the condition did not hold in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("mail adapter", () => {
  let stub: SmtpStub;
  const links = resetLinkKey(randomBytes(32).toString("base64url"));
  const noGate: EffectGate = {
    ask: () => Promise.reject(new Error("a reset mail asks no database")),
  };
  const window = () => ({
    signal: new AbortController().signal,
    deadline: new Date(Date.now() + 60_000),
  });
  const effect = (payload: unknown): ClaimedEffect =>
    ({ id: randomUUID(), key: `mail.test.${randomUUID()}`, payload }) as unknown as ClaimedEffect;
  const resetPayload = (to: string) => ({
    kind: "mail",
    template: "password_reset",
    to,
    reset: randomUUID(),
    locale: "it",
    link: "https://example.test/reset-password",
  });

  beforeAll(async () => {
    stub = await startSmtpStub();
  });
  afterAll(async () => {
    await stub.stop();
  });

  const adapter = () => {
    const settings: MailSettings = {
      host: stub.host,
      port: stub.port,
      user: stub.user,
      password: stub.password,
      from: "noreply@example.test",
      allowList: [GIULIA],
      security: "local",
    };
    return mailAdapter(settings, smtpDriver(settings), links);
  };

  it("fails, without connecting, an effect it does not know or a recipient off the allow-list", async () => {
    const before = stub.connections();
    for (const [index, payload] of [
      {},
      null,
      { ...resetPayload(GIULIA), template: "welcome" },
      { ...resetPayload(GIULIA), locale: "fr" },
      { ...resetPayload(GIULIA), reset: "not-a-uuid" },
      resetPayload("other@example.test"),
      resetPayload("GIULIA@example.test"),
    ].entries()) {
      const plan = await adapter()(effect(payload), window(), noGate);
      expect("failed" in plan && plan.failed === true, `payload ${index} fails`).toBe(true);
    }
    expect(stub.connections()).toBe(before);
  });

  it("prepares a request the delivery starts: the stub receives the link, whose token only the mail carries", async () => {
    const payload = resetPayload(GIULIA);
    const plan = await adapter()(effect(payload), window(), noGate);
    expect("start" in plan, "prepared").toBe(true);
    expect(stub.received.length, "messages before start").toBe(0);
    const delivery = await (plan as { start: (w: unknown) => Promise<unknown> }).start(window());
    const messageId = (delivery as { messageId?: unknown } | null)?.messageId;
    expect(
      typeof messageId === "string" && /^<.+@example\.test>$/.test(messageId),
      "delivery reports the message id",
    ).toBe(true);
    const received = stub.received.at(-1);
    const text = received ? mailText(received) : "";
    const token = resetToken(links, payload.reset);
    expect(text.includes(`${payload.link}#token=${token}`)).toBe(true);
    expect(JSON.stringify(payload).includes(token)).toBe(false);
  });

  it("returns failed for a refusal and throws for a lost answer, which the delivery marks unknown", async () => {
    stub.setFault({ at: "rcpt", reply: 550 });
    const refused = await adapter()(effect(resetPayload(GIULIA)), window(), noGate);
    const outcome = await (refused as { start: (w: unknown) => Promise<unknown> }).start(window());
    expect(
      typeof outcome === "object" && outcome !== null && "failed" in outcome && outcome.failed,
      "refusal fails",
    ).toBe(true);
    stub.setFault({ at: "drop-after-message" });
    const lost = await adapter()(effect(resetPayload(GIULIA)), window(), noGate);
    await expect(
      (lost as { start: (w: unknown) => Promise<unknown> }).start(window()),
    ).rejects.toBeInstanceOf(MailOutcomeUnknownError);
    stub.setFault(undefined);
  });
});
