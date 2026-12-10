// SPDX-License-Identifier: AGPL-3.0-only
// The settings of the one mail driver (S08): SMTP, from the environment only.
// The repository and CI hold the names below, never a value. On a server the
// administrator sets them: the SMTP relay of a mail provider, its credentials,
// the sender address and the allow-list. Examples use reserved domains such as
// example.test; the real values exist only in the server's environment.
//
// - WEFT_SMTP_HOST, WEFT_SMTP_PORT, WEFT_SMTP_USER, WEFT_SMTP_PASSWORD and
//   WEFT_SMTP_FROM are required: the worker refuses to start without any of
//   them, naming the setting and never printing a value.
// - WEFT_MAIL_ALLOWLIST lists the exact addresses Weft may send to, separated
//   by commas. Missing or empty, every send is refused; the worker still starts.
//   An entry that is not a bare address (a display name, spaces inside, angle
//   brackets) refuses the start.
//
// The connection: port 465 or 2465 is TLS from the first byte; any other port
// must offer STARTTLS, and the driver refuses to go on without it, except to a
// server on this computer (127.0.0.1, ::1, localhost), which is only ever a
// local stub. Credentials never cross a network in clear.

/** The required settings, by name. */
export const SMTP_VARIABLES = [
  "WEFT_SMTP_HOST",
  "WEFT_SMTP_PORT",
  "WEFT_SMTP_USER",
  "WEFT_SMTP_PASSWORD",
  "WEFT_SMTP_FROM",
] as const;

/** The allow-list of exact recipient addresses. */
export const ALLOWLIST_VARIABLE = "WEFT_MAIL_ALLOWLIST";

/** Mail is not configured, or configured wrongly. The message names settings, never values. */
export class MailConfigError extends Error {
  constructor(problem: string) {
    super(`mail is not configured: ${problem}`);
    this.name = "MailConfigError";
  }
}

/**
 * A bare address: a local part of the usual characters and a domain of labels,
 * at most 254 characters. No display name, no angle brackets, no spaces, no
 * quotes, no line breaks: nothing that could carry a second header or address.
 */
const ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function isBareAddress(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && ADDRESS.test(value);
}

/** How the driver protects the connection. */
export type SmtpSecurity = "tls" | "starttls" | "local";

export interface MailSettings {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  /** The sender, a bare address (for example noreply@example.test). */
  readonly from: string;
  /** The exact addresses mail may go to. Empty: every send is refused. */
  readonly allowList: readonly string[];
  readonly security: SmtpSecurity;
}

const LOCAL_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/** Ports where the server expects TLS from the first byte. */
const TLS_PORTS = new Set([465, 2465]);

/** The allow-list from its setting: [] when missing or empty. */
export function readAllowList(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === "") return Object.freeze([]);
  const entries = value.split(",").map((entry) => entry.trim());
  if (!entries.every(isBareAddress)) {
    throw new MailConfigError(
      `${ALLOWLIST_VARIABLE} must list bare addresses separated by commas, with no names or brackets`,
    );
  }
  return Object.freeze([...new Set(entries)]);
}

/** Text a setting may hold: something, and no line break or other control character. */
const PLAIN = /^[^\p{Cc}]+$/u;

/** The settings from the environment, or MailConfigError naming the first problem. */
export function readMailSettings(env: NodeJS.ProcessEnv = process.env): MailSettings {
  for (const name of SMTP_VARIABLES) {
    const value = env[name];
    if (value === undefined || value === "") throw new MailConfigError(`${name} is not set`);
    if (!PLAIN.test(value)) throw new MailConfigError(`${name} holds a control character`);
  }
  const host = (env.WEFT_SMTP_HOST as string).trim();
  if (host === "" || host.length > 253 || /\s/.test(host)) {
    throw new MailConfigError("WEFT_SMTP_HOST must be a host name or address");
  }
  const portText = (env.WEFT_SMTP_PORT as string).trim();
  const port = /^\d{1,5}$/.test(portText) ? Number(portText) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MailConfigError("WEFT_SMTP_PORT must be a port number from 1 to 65535");
  }
  const from = (env.WEFT_SMTP_FROM as string).trim();
  if (!isBareAddress(from)) {
    throw new MailConfigError("WEFT_SMTP_FROM must be a bare address, with no name or brackets");
  }
  const security: SmtpSecurity = TLS_PORTS.has(port)
    ? "tls"
    : LOCAL_HOSTS.has(host.toLowerCase())
      ? "local"
      : "starttls";
  return Object.freeze({
    host,
    port,
    user: env.WEFT_SMTP_USER as string,
    password: env.WEFT_SMTP_PASSWORD as string,
    from,
    allowList: readAllowList(env[ALLOWLIST_VARIABLE]),
    security,
  });
}

/**
 * Whether mail may go to `address`: only when it is, character for character,
 * one of the allow-list's entries. An address that differs only in case, a
 * plus tag, a display name or spaces is refused, and so is every address when
 * the list is empty.
 */
export function isAllowedRecipient(allowList: readonly string[], address: unknown): boolean {
  return isBareAddress(address) && allowList.includes(address);
}
