// SPDX-License-Identifier: AGPL-3.0-only
// Keeps credentials out of the browser suite's artefact. CI runs it after the
// suite, pass or fail, and uploads the artefact only when it succeeds. It reads
// every file under each given folder, and every entry of every zip inside
// (Playwright traces, and the zip the HTML report embeds in its page as
// base64), names and contents alike, and looks for what follows. It reads the
// text as written and decoded: as Latin-1 and as UTF-8, JSON escapes (also
// nested, \t, \n and \uXXXX included), HTML entities (named and numeric),
// percent-encoding, multipart form bodies (split at the delimiters of their
// own boundary; each field's value whole, over several lines too, up to 400
// characters, and past that its first line), and runs of base64 that decode to
// text.
// - an install code, as the installer reads it (five groups of five letters);
// - a recovery code of the second factor (four groups of four letters);
// - the key of an authenticator app as Weft shows it (eight groups of four
//   base32 letters), and an otpauth:// address with its secret;
// - a session cookie with its value (`session_token=...`), and the cookie of an
//   enrolment offer (`weft.enrolment=...`, S07);
// - the token of a password reset link (`wpr_` and 43 base64url characters,
//   S08), as written and percent-encoded;
// - in a field, a cookie or a key of JSON, wherever its name and its value
//   appear together: the ticket of an enrolment (the hidden field `ticket`), a
//   session or enrolment cookie as a name/value object (how traces and HAR keep
//   cookies and headers), a session `token`, and a recovery code typed into a
//   recovery field (`code`) in any form the server accepts: lowercase, with
//   dashes, any whitespace the server drops (spaces, tabs, line breaks,
//   Unicode spaces) or none. Only the value of a cookie or header object is
//   read with its name, so a cleared cookie's other fields (its domain, say)
//   are not taken for its value;
// - the value of every variable of its own environment that holds a secret:
//   the ones in SECRET_VARIABLES, any whose name says secret, token, password,
//   key, credential or the like, and the credentials of any URL with them (the
//   password of its user part and secret query parameters such as `password`,
//   as written and decoded). CI runs it with the environment of the browser
//   suite, so whatever the suite was given is covered.
// A file that holds any of them, or that cannot be read through (a zip whose
// entry would inflate past 64 MiB, or the whole zip past 256 MiB), is deleted,
// and the run fails. Every zip of the scan together, nested and embedded ones
// included, may inflate to 1 GiB: each deflated entry is inflated only up to
// what is left of that budget, taken before it is inflated. An entry that
// needs more than is left, or any deflated entry once nothing is left, stops
// the scan, which fails: no further deflated entry is inflated. (An entry that
// fits exactly passes; a stored entry is not charged, as it inflates nothing;
// a later file may still be read up to its first deflated entry.) A folder that is missing or cannot be read fails the run
// too, as does any error of its own. It prints the kind of finding and the
// file's path only when the path itself is plain and holds nothing; otherwise
// a fingerprint of it. Values are never printed.
//
// Usage: node scripts/scan-browser-artefact.mjs <folder>...
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";

/** Variables whose values must never be in the artefact, when set (8 characters or more). */
export const SECRET_VARIABLES = ["WEFT_AUTH_SECRET", "WEFT_BROWSER_PASSWORD"];

/**
 * Names of variables and query parameters that hold a secret, whatever else
 * they are called, with words joined by `_` or `-` (`API_KEY`, `api-key`).
 */
const SECRET_NAME =
  /SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE|CREDENTIAL|API[_-]?KEY|ACCESS[_-]?KEY|AUTH|COOKIE|SESSION|(?:^|[_-])PAT(?:[_-]|$)|(?:^|[_-])KEY(?:[_-]|$)/i;

/** The secrets of `env`: values of secret variables, and credentials inside URLs. */
export function secretsOf(env) {
  const secrets = new Set();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    if ((SECRET_VARIABLES.includes(name) || SECRET_NAME.test(name)) && value.length >= 8) {
      secrets.add(value);
    }
    for (const credential of urlCredentials(value)) {
      if (credential.length >= 4) secrets.add(credential);
    }
  }
  return [...secrets];
}

const URL_TOKEN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/**
 * Every form in which a URL inside `value` carries a credential: the password
 * of its user part, and any query parameter whose name says secret (the
 * PostgreSQL driver takes `password` from there too), each as written and
 * decoded. URLs are read as the driver reads them; one the parser refuses is
 * still searched as text, so a malformed URL never hides its password.
 */
export function urlCredentials(value) {
  const found = new Set();
  const add = (text) => {
    if (!text) return;
    found.add(text);
    found.add(decoded(text));
    found.add(decoded(text.replaceAll("+", " ")));
  };
  // A variable that is a URL is read whole, as the driver would, spaces and all.
  const tokens = [...value.matchAll(URL_TOKEN)].map(([token]) => token);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) tokens.push(value);
  for (const token of tokens) {
    // As written: the user part's password, and each secret query parameter.
    const userPart = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\s]*)@/i.exec(token)?.[1];
    if (userPart?.includes(":")) add(userPart.slice(userPart.indexOf(":") + 1));
    for (const [key, raw] of rawQuery(token)) {
      if (SECRET_NAME.test(decoded(key)) || SECRET_NAME.test(decoded(key.replaceAll("+", " ")))) {
        add(raw);
      }
    }
    // As parsed, the way pg-connection-string does it.
    const url = parsed(token);
    if (!url) continue;
    add(url.password);
    for (const [key, parameter] of url.searchParams) {
      if (SECRET_NAME.test(key)) add(parameter);
    }
  }
  found.delete("");
  return found;
}

/**
 * The query parameters of `token` as written: everything after the first `?`
 * up to the fragment, split at `&`, each at its first `=`. A value keeps every
 * other character, a literal `;` included, as the parser keeps it. The pairs
 * of a split at `;` too are added, for a query that uses it as a separator.
 */
function rawQuery(token) {
  const start = token.indexOf("?");
  if (start < 0) return [];
  const end = token.indexOf("#", start);
  const query = token.slice(start + 1, end < 0 ? undefined : end);
  return [...query.split("&"), ...query.split(/[&;]/)]
    .filter((pair) => pair.includes("="))
    .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]);
}

/** `text` percent-decoded, as far as it decodes; a malformed escape stays as written. */
function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
}

/** `token` read as pg-connection-string reads a connection string, or null. */
function parsed(token) {
  let text = token;
  if (/ |%[^a-f0-9]|%[a-f0-9][^a-f0-9]/i.test(text)) {
    text = encodeURI(text).replace(/%25(\d\d)/g, "%$1");
  }
  for (const candidate of [text, text.replace("@/", "@___DUMMY___/")]) {
    try {
      return new URL(candidate, "postgres://base");
    } catch {
      // try the next reading
    }
  }
  return null;
}

const PATTERNS = [
  ["an install code", /[0-9A-HJKMNP-TV-Z]{5}(?:-[0-9A-HJKMNP-TV-Z]{5}){4}/i],
  // S07, as Weft shows them: in capitals. Lowercase text (minified code, prose)
  // falls too easily into groups of four letters.
  ["a recovery code", /\b[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}\b/],
  ["a key of an authenticator app", /\b[A-Z2-7]{4}(?: [A-Z2-7]{4}){7}\b/],
  [
    "an otpauth address with its secret",
    /otpauth(?::|%3A)(?:\/\/|%2F%2F)[^\s"'<>]*?secret(?:=|%3D)[A-Z2-7]{16}/i,
  ],
  ["a session cookie", /session_token(?:=|%3D)\s*"?[A-Za-z0-9._~%+/=-]{16,}/i],
  ["an enrolment cookie", /weft\.enrolment(?:=|%3D)\s*"?[A-Za-z0-9_-]{16,}/i],
  // S08: the token of a reset link, the same shape as RESET_TOKEN of @weft/core.
  ["a password reset token", /wpr_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/],
];

/** The hidden field that carries the ticket of an enrolment (S07). */
const TICKET_FIELD = /^ticket$/i;
/** Cookies that carry a credential, by their name: a session, or an enrolment offer. */
const SESSION_COOKIE = /^(?:__Secure-|__Host-)?[\w.-]*session_(?:token|data)$/i;
const ENROLMENT_COOKIE = /^(?:__Secure-|__Host-)?[\w.-]*\.enrolment$/i;
/** A key that holds a session token in JSON, as Better Auth answers a sign-in. */
const TOKEN_KEY = /^(?:session_?)?token$/i;
/** The fields a recovery code is typed into. */
const RECOVERY_FIELD = /^(?:code|recovery[\w-]*)$/i;
/**
 * A recovery code in its stored form: 16 letters of the alphabet of the codes,
 * and no more letters right after them.
 */
const RECOVERY_STORED = /^[0-9A-HJKMNP-TV-Z]{16}(?![0-9A-Z])/;
/** A recovery code in four groups, in any case, apart by spaces or dashes. */
const RECOVERY_GROUPED = /^[0-9a-hjkmnp-tv-z]{4}(?:[\s-]+[0-9a-hjkmnp-tv-z]{4}){3}$/i;

/** Whether `value` is a credential of some length: not a mask of "_" or empty. */
const substantial = (value, length) => value.replaceAll("_", "").length >= length;

/**
 * Whether `value` is a recovery code. In a recovery field, any form the server
 * accepts. Elsewhere (the value of a fill, say), four groups apart by spaces, or
 * by dashes when it has a capital or a digit: lowercase words joined by dashes
 * (`data-grab-step-next`) are names, not codes.
 */
function isRecoveryCode(value, inRecoveryField) {
  // As the server normalises it (normalizeRecoveryCode): \s in JavaScript is
  // every space, tab, line break and Unicode space.
  if (inRecoveryField) return RECOVERY_STORED.test(value.replace(/[\s-]/g, "").toUpperCase());
  if (!RECOVERY_GROUPED.test(value)) return false;
  return /\s/.test(value) || /[A-Z0-9]/.test(value);
}

/** `text` with `+` as a space and percent-escapes decoded, as a form body is read. */
const formDecoded = (text) => decoded(text.replaceAll("+", " "));

/** The longest multipart value read whole; past it, only its first line is read. */
const MULTIPART_VALUE = 400;

/**
 * The boundaries of the multipart bodies in `text`: from a content type
 * (`boundary=...`, as HAR's mimeType keeps it), and from a body's own first
 * delimiter line, the one before a part's headers when one of them is its
 * Content-Disposition. The headers before it may be folded: a line that
 * starts with a space or a tab continues the header above (RFC 5322), and
 * Content-Disposition itself may be folded after its "form-data". A boundary
 * may hold spaces, but not end with one (RFC 2046).
 */
function boundariesOf(text) {
  const found = new Set();
  for (const match of text.matchAll(/boundary=(?:"([^"\r\n]{1,70})"|([^\s;,"'\\]{1,70}))/gi)) {
    found.add(match[1] ?? match[2]);
  }
  for (const match of text.matchAll(
    /(?:^|\n)--([^\r\n]{0,69}[^\s])[ \t]*\r?\n(?:(?:[\w-]+:|[ \t])[^\r\n]*\r?\n){0,32}?content-disposition:[ \t]*form-data/gi,
  )) {
    found.add(match[1]);
  }
  return found;
}

/**
 * The fields of the multipart bodies in `text`, split at their real
 * delimiters: "--" and the boundary (or the closing one, with "--" after it)
 * alone up to the end of its line. A line of a value that only starts with
 * dashes is content. Each value is read whole, up to MULTIPART_VALUE characters.
 */
function* multipartFields(text) {
  for (const boundary of boundariesOf(text)) {
    const escaped = boundary.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
    // The boundary never occurs in a part's content, so "--" and the
    // boundary, alone up to the line's end (or the end of a string of JSON),
    // is a delimiter wherever it starts.
    const delimiter = new RegExp(`(?:\\r?\\n)?--${escaped}(?:--)?[ \\t]*(?=\\r?\\n|$|["\\\\])`);
    for (const part of text.split(delimiter).slice(1)) {
      // The part's headers, in any order, up to the empty line; then its value.
      const split = /^\r?\n((?:[^\r\n]+\r?\n)*)\r?\n([\s\S]*)$/.exec(part);
      // Folded headers read as one line each.
      const headers = split?.[1].replace(/\r?\n[ \t]+/g, " ");
      const name =
        headers && /^content-disposition:[ \t]*form-data;[ \t]*name="([^"]*)"/im.exec(headers)?.[1];
      if (typeof name === "string" && split[2].length <= MULTIPART_VALUE) yield [name, split[2]];
    }
  }
}

/**
 * The names and values `text` holds together: attributes of one HTML element,
 * strings of one JSON object with a "name" (DOM snapshots, headers, cookies,
 * form fields), `name=value` pairs (form bodies, queries, cookie headers), and
 * keys of JSON with their string values.
 */
function* pairs(text) {
  for (const [tag] of text.matchAll(/<[a-z][^<>]{0,4000}>/gi)) {
    const attributes = {};
    for (const match of tag.matchAll(
      /\b(name|value)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi,
    )) {
      attributes[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4];
    }
    if (attributes.name !== undefined && attributes.value !== undefined) {
      yield [attributes.name, attributes.value];
    }
  }
  // The value of an object with a name: `value`, or a DOM snapshot's
  // `__playwright_value_`; never its other fields.
  for (const [object] of text.matchAll(/\{[^{}]{0,4000}\}/g)) {
    const name = /"name"\s*:\s*"([^"]*)"/.exec(object)?.[1];
    if (name === undefined) continue;
    for (const match of object.matchAll(/"([\w-]+)"\s*:\s*"([^"]*)"/g)) {
      if (/value/i.test(match[1])) yield [name, match[2]];
    }
  }
  for (const match of text.matchAll(/(?:^|[?&;,\s"'(])([\w.-]+)=([^&;,\s"'<>()]*)/g)) {
    yield [match[1], formDecoded(match[2])];
  }
  // A recovery field of a form body, whose value may hold spaces as typed.
  for (const match of text.matchAll(
    /(?:^|[?&;\s"'(])(code|recovery[\w-]*)=([^&"'<>\r\n]{1,100})/gi,
  )) {
    yield [match[1], formDecoded(match[2])];
  }
  // The fields of a multipart form body: each value whole, line breaks
  // included, as the server's formData() reads it (multipartFields); and
  // below, its first line alone, for a value too long to read whole or a body
  // whose boundary is not in the text.
  yield* multipartFields(text);
  for (const match of text.matchAll(
    /content-disposition:[ \t]*form-data;[ \t]*name="([^"]*)"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([^\r\n]{0,200})/gi,
  )) {
    yield [match[1], match[2]];
  }
  for (const match of text.matchAll(/"([\w.-]+)"\s*:\s*"([^"]*)"/g)) yield [match[1], match[2]];
}

/** The kinds of credential the names and values of `text` hold, added to `found`. */
function pairFindings(text, found) {
  for (const [name, raw] of pairs(text)) {
    const value = raw.trim();
    if (TICKET_FIELD.test(name) && /^[A-Za-z0-9_-]+$/.test(value) && substantial(value, 16)) {
      found.add("the ticket of an enrolment");
    }
    if (SESSION_COOKIE.test(name) && substantial(value, 16)) found.add("a session cookie");
    if (ENROLMENT_COOKIE.test(name) && substantial(value, 16)) found.add("an enrolment cookie");
    if (TOKEN_KEY.test(name) && /^[A-Za-z0-9._~-]{24,}$/.test(value) && substantial(value, 24)) {
      found.add("a session token");
    }
    if (isRecoveryCode(value, RECOVERY_FIELD.test(name))) found.add("a recovery code");
  }
}

/** The characters JSON writes as `\t`, `\n` and the like. */
const JSON_ESCAPES = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** `text` with the escapes of JSON undone, also when JSON was written into JSON. */
function unescapedJson(text) {
  let current = text;
  for (let round = 0; round < 3; round++) {
    const next = current
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/\\([bfnrt])/g, (_, letter) => JSON_ESCAPES[letter])
      .replace(/\\(["'\\/])/g, "$1");
    if (next === current) break;
    current = next;
  }
  return current;
}

/** The named HTML entities the scan decodes: quotes, brackets, `&` and spaces. */
const HTML_ENTITIES = {
  quot: '"',
  apos: "'",
  lt: "<",
  gt: ">",
  amp: "&",
  nbsp: "\u00a0",
  tab: "\t",
  newline: "\n",
  ensp: "\u2002",
  emsp: "\u2003",
  thinsp: "\u2009",
};

/** `text` with numeric HTML entities and the named ones above decoded. */
const unescapedHtml = (text) =>
  text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]+));/gi, (whole, decimal, hex, name) => {
    const code =
      decimal !== undefined
        ? Number(decimal)
        : hex !== undefined
          ? Number.parseInt(hex, 16)
          : undefined;
    if (code !== undefined) return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    return HTML_ENTITIES[name.toLowerCase()] ?? whole;
  });

/** Every reading of `text` the scan searches: as written, and decoded each way. */
function views(text) {
  const json = unescapedJson(text);
  const readings = new Set([text, json, unescapedHtml(text), unescapedHtml(json)]);
  for (const reading of [...readings]) readings.add(decoded(reading));
  return [...readings];
}

/** Runs of base64 long enough to hide a credential. */
const BASE64_RUN = /[A-Za-z0-9+/_-]{24,}={0,2}/g;

/**
 * Whether `bytes` read as text: almost all printable ASCII, or valid UTF-8
 * whose characters are almost all printable (a body with Unicode spaces).
 */
function isText(bytes) {
  if (bytes.length === 0) return false;
  let printable = 0;
  for (const byte of bytes)
    if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127)) printable++;
  if (printable / bytes.length >= 0.95) return true;
  const text = bytes.toString("utf8");
  if (text.includes("\ufffd")) return false;
  const characters = [...text];
  const control = characters.filter((character) => {
    const code = character.codePointAt(0) ?? 0;
    const breaks = code === 9 || code === 10 || code === 13;
    return !breaks && (code < 32 || (code >= 0x7f && code < 0xa0));
  });
  return 1 - control.length / characters.length >= 0.95;
}

/** `bytes` as text: as Latin-1, and as UTF-8 too when it holds more than ASCII. */
function readings(bytes) {
  const latin1 = bytes.toString("latin1");
  return bytes.some((byte) => byte >= 0x80) ? [latin1, bytes.toString("utf8")] : [latin1];
}

/** The kinds of credential `text` holds in any of its readings, added to `found`. */
function textFindings(text, found) {
  for (const view of views(text)) {
    for (const [kind, pattern] of PATTERNS) if (pattern.test(view)) found.add(kind);
    pairFindings(view, found);
  }
}

const EMBEDDED_ZIP = /data:application\/zip;base64,([A-Za-z0-9+/=]+)/g;

/** At most this many bytes out of one entry of a zip, and out of a whole zip. */
export const ZIP_ENTRY_LIMIT = 64 * 1024 * 1024;
export const ZIP_LIMIT = 256 * 1024 * 1024;
/** What every zip of one scan may inflate to together, nested and embedded ones included. */
export const SCAN_INFLATE_LIMIT = 1024 * 1024 * 1024;

/** The inflate budget of one scan: bytes left, and how many entries were inflated. */
export const inflateBudget = (left = SCAN_INFLATE_LIMIT) => ({ left, inflations: 0 });

/** The scan's inflate budget is spent: the scan stops and fails. */
export class BudgetSpent extends Error {
  constructor() {
    super("the scan inflates past its limit");
  }
}

/**
 * The entries of a zip archive, decompressed. Throws when it cannot read one,
 * and when an entry would inflate past ZIP_ENTRY_LIMIT or the whole zip past
 * ZIP_LIMIT: a file that cannot be read through is a finding. Each entry is
 * inflated only up to what is left of `budget`; when that is not enough, or
 * nothing is left before an entry, it throws BudgetSpent, which stops the scan.
 */
export function zipEntries(buffer, budget = inflateBudget()) {
  let end = -1;
  for (let at = buffer.length - 22; at >= Math.max(0, buffer.length - 22 - 65_535); at--) {
    if (buffer.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error("no end of central directory");
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  const entries = [];
  let inflated = 0;
  for (let i = 0; i < count; i++) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error("bad central directory");
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString("utf8", at + 46, at + 46 + nameLength);
    if (size === 0xffffffff || local === 0xffffffff) throw new Error("zip64 is not read");
    if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error("bad local header");
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + size);
    let data;
    if (method === 0) data = raw;
    else if (method === 8) {
      if (budget.left <= 0) throw new BudgetSpent();
      const zipLeft = ZIP_LIMIT - inflated;
      if (zipLeft <= 0) throw new Error("the zip inflates past its limit");
      // The allowance is taken from the budget before inflating: an entry
      // that fails part way has spent all of it, so failing entries cannot
      // make the scan inflate without end.
      const left = budget.left;
      const allowed = Math.min(ZIP_ENTRY_LIMIT, zipLeft, left);
      budget.left -= allowed;
      budget.inflations += 1;
      try {
        data = inflateRawSync(raw, { maxOutputLength: allowed });
      } catch (error) {
        if (allowed === left && error?.code === "ERR_BUFFER_TOO_LARGE") throw new BudgetSpent();
        throw error;
      }
      budget.left += allowed - data.length;
    } else throw new Error(`compression ${method} is not read`);
    inflated += data.length;
    if (inflated > ZIP_LIMIT) throw new Error("the zip inflates past its limit");
    entries.push({ name, data });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const isZip = (data) => data.length >= 4 && data.readUInt32LE(0) === 0x04034b50;

/** The kinds of credential `data` holds, looking inside zips, as a set of names. */
export function findings(data, secrets, depth = 0, budget = inflateBudget()) {
  const found = new Set();
  if (depth > 4) {
    found.add("zips nested too deep to read");
    return found;
  }
  const text = data.toString("latin1");
  for (const reading of readings(data)) textFindings(reading, found);
  // Base64 that decodes to text, such as a body a trace keeps encoded.
  for (const [run] of text.matchAll(BASE64_RUN)) {
    const bytes = Buffer.from(run.replaceAll("-", "+").replaceAll("_", "/"), "base64");
    if (isText(bytes)) for (const reading of readings(bytes)) textFindings(reading, found);
  }
  for (const secret of secrets) {
    if (data.includes(Buffer.from(secret, "utf8"))) found.add("a secret of this run");
  }
  const inner = [];
  if (isZip(data)) inner.push(data);
  for (const match of text.matchAll(EMBEDDED_ZIP)) inner.push(Buffer.from(match[1], "base64"));
  for (const zip of inner) {
    try {
      for (const entry of zipEntries(zip, budget)) {
        for (const kind of findings(Buffer.from(entry.name, "utf8"), secrets, depth + 1, budget)) {
          found.add(kind);
        }
        for (const kind of findings(entry.data, secrets, depth + 1, budget)) found.add(kind);
      }
    } catch (error) {
      if (error instanceof BudgetSpent) throw error;
      found.add("a zip that cannot be read through");
    }
  }
  return found;
}

function* filesUnder(folder) {
  const entries = readdirSync(folder, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) yield* filesUnder(path);
    else yield path;
  }
}

const PLAIN_PATH = /^[A-Za-z0-9._/-]+$/;

/** A path as it may be printed: itself when plain and clean, else a fingerprint. */
function shown(path, nameFindings) {
  if (nameFindings.size === 0 && PLAIN_PATH.test(path)) return path;
  return `a file (sha256 ${createHash("sha256").update(path).digest("hex").slice(0, 12)})`;
}

/**
 * Scans `folders`, deletes every file with a finding; returns the lines to
 * print. Throws when a folder is missing or cannot be read, and BudgetSpent
 * when the zips of the scan would inflate past `budget`.
 */
export function scan(folders, env = process.env, budget = inflateBudget()) {
  const secrets = secretsOf(env);
  const report = [];
  for (const folder of folders) {
    if (!statSync(folder).isDirectory()) throw new Error("not a folder");
    for (const file of filesUnder(folder)) {
      const path = relative(process.cwd(), file);
      // The name draws on the same budget: a zip in a name is still a zip.
      const named = findings(Buffer.from(path, "utf8"), secrets, 0, budget);
      let found;
      try {
        found = findings(readFileSync(file), secrets, 0, budget);
      } catch (error) {
        // A spent budget stops the scan: nothing more is inflated, and no
        // later file is read.
        if (error instanceof BudgetSpent) throw error;
        found = new Set(["a file that cannot be read"]);
      }
      for (const kind of named) found.add(`${kind} in its name`);
      if (found.size === 0) continue;
      rmSync(file, { force: true });
      report.push(`${shown(path, named)}: ${[...found].sort().join(", ")}; removed`);
    }
  }
  return report;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const folders = process.argv.slice(2);
  if (folders.length === 0) {
    console.error("usage: node scripts/scan-browser-artefact.mjs <folder>...");
    process.exit(2);
  }
  let report;
  try {
    report = scan(folders);
  } catch {
    // Never the error's text: it could name a file or quote what it read.
    console.error("scan-browser-artefact: the artefact could not be scanned; it must not be kept");
    process.exit(1);
  }
  for (const line of report) console.error(`scan-browser-artefact: ${line}`);
  if (report.length > 0) {
    console.error("scan-browser-artefact: credentials found in the artefact; it must not be kept");
    process.exit(1);
  }
  console.log(`scan-browser-artefact: no credentials in ${folders.length} folder(s)`);
}
