// SPDX-License-Identifier: AGPL-3.0-only
// scripts/scan-browser-artefact.mjs: the browser suite's artefact keeps no
// install code, recovery code (also as typed into its field), key of an
// authenticator app or otpauth address, ticket or cookie of an enrolment,
// session cookie or token, or secret of the run, in plain files, in
// Playwright traces (zips) or in the zip the HTML report embeds as base64, in
// the serialised forms Playwright writes (JSON, HTML entities, form and
// multipart bodies, UTF-8). A file that holds one is removed and the run
// fails, without printing the value. This is the second layer: browser tests
// that may meet a credential are sealed and publish nothing (run-tests.mjs).
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCANNER = join(HERE, "../../../scripts/scan-browser-artefact.mjs");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Made up for this test: shaped like the real thing, valid nowhere. */
const CODE = "7Q3ZK-M4XPR-T8VW2-HJ6NB-C5DGF";
const COOKIE = "weft.session_token=Zm9vYmFyYmF6cXV4c2VudGluZWw.c2lnbmF0dXJl";
const SECRET = "sentinel-secret-of-this-run-0123456789";
const PASSWORD = "sentinel-password-of-the-fixture";
/** The secrets of the second factor (S07), as Weft shows them. */
const RECOVERY = "7Q3Z-KM4X-PRT8-VW2H";
const KEY = "JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP";
const OTPAUTH =
  "otpauth://totp/Weft:marco%40bottega-esempio.example?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Weft";
/** The ticket of an enrolment, its cookie, and a session cookie's value and token (S07). */
const TICKET = "c2VudGluZWwtdGlja2V0LW9mLWFuLWVucm9sbWVudC0wMTIzNDU2Nzg5";
const ENROLMENT = `weft.enrolment=${TICKET}`;
const TOKEN = "SentinelSessionToken0123456789ab";
const SESSION_VALUE = `${TOKEN}.c2lnbmF0dXJlLW9mLXRoZS1jb29raWU`;
/** The token of a password reset link (S08): wpr_ and 43 base64url characters. */
const RESET = "wpr_U2VudGluZWwtcmVzZXQtdG9rZW4tb2YtdGhpcy1ydW4";

/** A zip archive of `files`, each stored or deflated, as Playwright and its reporter write them. */
function zip(files: Record<string, string | Buffer>, deflate = true): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const stored = deflate ? deflateRawSync(data) : data;
    const fileName = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, fileName, stored);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + stored.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** An artefact folder with `files`, as .test-results/browser/ holds them. */
function artefact(files: Record<string, string | Buffer>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "weft-artefact-")));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

function run(folder: string, extra: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [SCANNER, folder], {
    encoding: "utf8",
    env: { ...process.env, WEFT_AUTH_SECRET: SECRET, WEFT_BROWSER_PASSWORD: PASSWORD, ...extra },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const CLEAN = {
  "report.json": JSON.stringify({ suites: [{ title: "first owner in a real browser" }] }),
  "report/index.html": `<script>window.playwrightReportBase64 = "data:application/zip;base64,${zip({ "report.json": '{"ok":true}' }).toString("base64")}";</script>`,
  "output/test-chromium/trace.zip": zip({ "trace.trace": '{"type":"action","title":"Click"}' }),
  "output/test-chromium/test-finished-1.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
};

describe("browser artefact scan", () => {
  it("passes an artefact without credentials and changes nothing", () => {
    const folder = artefact(CLEAN);
    const { status, output } = run(folder);
    expect(status, output).toBe(0);
    for (const path of Object.keys(CLEAN)) expect(existsSync(join(folder, path)), path).toBe(true);
  });

  it("removes every file that holds a credential, wherever it hides, and fails without printing it", () => {
    const leaks: Record<string, string | Buffer> = {
      "report.json": JSON.stringify({ steps: [{ title: `Fill "${CODE}" getByLabel('Codice')` }] }),
      "output/a/error-context.md": `- textbox "Codice di installazione": ${CODE.toLowerCase()}`,
      "output/b/trace.zip": zip({
        "0-trace.network": `{"headers":[{"name":"cookie","value":"${COOKIE}"}]}`,
      }),
      "output/c/trace.zip": zip({ "resources/body.txt": `secret=${SECRET}` }, false),
      "output/d/trace.zip": zip({ "inner.zip": zip({ "x.trace": `password ${PASSWORD}` }) }),
      "report/index.html": `<script>window.playwrightReportBase64 = "data:application/zip;base64,${zip({ "report.json": `{"stdout":"${COOKIE.replace("=", "%3D")}"}` }).toString("base64")}";</script>`,
      "output/e/broken.zip": Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.alloc(40),
      ]),
    };
    const folder = artefact({
      ...leaks,
      "output/clean/trace.zip": CLEAN["output/test-chromium/trace.zip"],
    });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    for (const path of Object.keys(leaks)) {
      expect(existsSync(join(folder, path)), path).toBe(false);
      expect(output).toContain(path);
    }
    expect(existsSync(join(folder, "output/clean/trace.zip"))).toBe(true);
    expect(output).toContain("an install code");
    expect(output).toContain("a session cookie");
    expect(output).toContain("a secret of this run");
    expect(output).toContain("a zip that cannot be read through");
    for (const value of [CODE, CODE.toLowerCase(), COOKIE, SECRET, PASSWORD, "Zm9vYmFy"]) {
      expect(output).not.toContain(value);
    }
  });

  it("finds the recovery codes, the key and the otpauth address of the second factor, and passes their masks", () => {
    const leaks: Record<string, string | Buffer> = {
      "output/a/error-context.md": `- listitem: ${RECOVERY}`,
      "report.json": JSON.stringify({ errors: [{ message: `Expected: "${KEY}"` }] }),
      "output/b/trace.zip": zip({ "resources/page.html": `<a href="${OTPAUTH}">app</a>` }),
      "output/c/trace.zip": zip({
        "resources/page.html": `<a href="${encodeURIComponent(OTPAUTH)}">app</a>`,
      }),
      "report/index.html": `<script>window.playwrightReportBase64 = "data:application/zip;base64,${zip({ "report.json": `{"stdout":"<li>${RECOVERY}</li>"}` }).toString("base64")}";</script>`,
    };
    // What the browser test hands the browser instead (test/browser/secrets.ts),
    // and text that only looks alike.
    const masks = {
      "output/masked/error-context.md": [
        `- listitem: ${RECOVERY.replace(/[A-Z0-9]/g, "_")}`,
        `- paragraph: ${KEY.replace(/[A-Z0-9]/g, "_")}`,
        `- link: ${OTPAUTH.replace(/secret=[A-Z2-7]+/, (s) => s.replace(/[A-Z2-7]/g, "_"))}`,
        "- paragraph: that will make sure this test does fail",
        "- generic: data-grab-step-next",
      ].join("\n"),
    };
    const folder = artefact({ ...leaks, ...masks });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    for (const path of Object.keys(leaks)) {
      expect(existsSync(join(folder, path)), path).toBe(false);
      expect(output).toContain(path);
    }
    for (const path of Object.keys(masks)) expect(existsSync(join(folder, path)), path).toBe(true);
    expect(output).toContain("a recovery code");
    expect(output).toContain("a key of an authenticator app");
    expect(output).toContain("an otpauth address with its secret");
    for (const value of [RECOVERY, KEY, OTPAUTH, "JBSWY3DP"]) {
      expect(output.includes(value), "the scan printed a value").toBe(false);
    }
  });

  it("finds the token of a password reset link, in an address, its fragment or a form, and passes what only looks alike", () => {
    const leaks: Record<string, string | Buffer> = {
      "output/a/error-context.md": `- link: http://127.0.0.1:3100/reset-password#token=${RESET}`,
      "report.json": JSON.stringify({ errors: [{ message: `Expected: "${RESET}"` }] }),
      "output/b/trace.zip": zip({
        "trace.network": JSON.stringify({
          url: `http://127.0.0.1:3100/reset-password%23token%3D${encodeURIComponent(RESET)}`,
        }),
      }),
      "output/c/trace.zip": zip({ "trace.trace": `{"params":{"token":"${RESET}"}}` }),
    };
    const lookalikes = {
      "output/plain/error-context.md": [
        `- paragraph: ${RESET.slice(0, -1)}`,
        `- paragraph: ${RESET.replace("wpr_", "wpx_")}`,
        "- paragraph: wpr_ is the prefix of a reset token",
      ].join("\n"),
    };
    const folder = artefact({ ...leaks, ...lookalikes });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    for (const path of Object.keys(leaks)) {
      expect(existsSync(join(folder, path)), path).toBe(false);
      expect(output).toContain(path);
    }
    for (const path of Object.keys(lookalikes)) {
      expect(existsSync(join(folder, path)), path).toBe(true);
    }
    expect(output).toContain("a password reset token");
    expect(output.includes(RESET.slice(4)), "the scan printed a value").toBe(false);
  });

  it("finds the ticket of an enrolment, session and enrolment cookies and typed recovery codes, written and encoded, and passes what only looks alike", () => {
    const ticket = TICKET;
    const typed = RECOVERY.toLowerCase().replaceAll("-", " ");
    const form = `ticket=${ticket}&code=${encodeURIComponent(typed).replaceAll("%20", "+")}`;
    const leaks: Record<string, string | Buffer> = {
      // The hidden field of the form, in a page and escaped in JSON.
      "output/a/page.html": `<input type="hidden" name="ticket" value="${ticket}">`,
      "output/b/page.html": `<input value='${ticket}' name=ticket type=hidden>`,
      "report.json": JSON.stringify({
        attachments: [{ body: `<input name="ticket" value="${ticket}">` }],
      }),
      "output/c/page.html": `&lt;input name=&quot;ticket&quot; value=&quot;${ticket}&quot;&gt;`,
      // A DOM snapshot of a trace, and the form as the browser posted it.
      "output/d/trace.zip": zip({
        "0-trace.trace": JSON.stringify([
          "INPUT",
          { type: "hidden", name: "ticket", value: ticket },
        ]),
      }),
      "output/e/trace.zip": zip({ "resources/post.txt": form }),
      "output/f/trace.zip": zip({
        "0-trace.network": JSON.stringify({ postData: { text: encodeURIComponent(form) } }),
      }),
      // Cookies as a header and as name/value objects, as HAR and traces keep them.
      "output/g/trace.zip": zip({
        "0-trace.network": JSON.stringify({ headers: [{ name: "cookie", value: ENROLMENT }] }),
      }),
      "output/h/trace.zip": zip({
        "0-trace.network": JSON.stringify({
          cookies: [{ name: "weft.session_token", value: SESSION_VALUE, path: "/" }],
        }),
      }),
      "output/i/trace.zip": zip({
        "0-trace.network": JSON.stringify({
          cookies: [{ value: ticket, name: "weft.enrolment", httpOnly: true }],
        }),
      }),
      "output/j/storage.json": JSON.stringify({
        cookies: [{ name: "__Secure-weft.session_token", value: SESSION_VALUE }],
      }),
      // The answer to a sign-in, with the token of the session.
      "output/k/trace.zip": zip({
        "resources/answer.json": JSON.stringify({ redirect: false, token: TOKEN }),
      }),
      // A recovery code typed lowercase with spaces, or with nothing between.
      "output/l/page.html": `<input name="code" value="${typed}">`,
      "output/m/trace.zip": zip({
        "0-trace.trace": JSON.stringify([
          "INPUT",
          { name: "code", __playwright_value_: RECOVERY.replaceAll("-", "").toLowerCase() },
        ]),
      }),
      "output/n/trace.zip": zip({
        "0-trace.trace": JSON.stringify({ method: "fill", params: { value: typed } }),
      }),
      // Encoded: a body kept as base64, and a page written into JSON twice.
      "output/o/trace.zip": zip({
        "0-trace.network": JSON.stringify({
          postData: { encoding: "base64", text: Buffer.from(form).toString("base64") },
        }),
      }),
      "output/p/report.json": JSON.stringify({
        log: JSON.stringify({ html: `<input name="ticket" value="${ticket}">` }),
      }),
    };
    // What a run without credentials holds, and text that only looks alike.
    const alike = {
      "output/clean/page.html": [
        `<input type="hidden" name="ticket" value="${"_".repeat(ticket.length)}">`,
        '<input name="code" value="123456" autocomplete="one-time-code">',
        '<input name="code" value="">',
        "<p>that will make sure this test does fail</p>",
      ].join(""),
      "output/clean/trace.zip": zip({
        "0-trace.network": JSON.stringify({
          headers: [{ name: "cookie", value: "weft_locale=it" }],
          cookies: [
            { name: "weft_locale", value: "it" },
            { name: "weft.session_token", value: "" },
          ],
          postData: { text: "code=123456" },
        }),
        "0-trace.trace": JSON.stringify(["DIV", { "data-grab": "data-grab-step-next" }]),
      }),
    };
    const folder = artefact({ ...leaks, ...alike });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    const kept = Object.keys(leaks).filter((path) => existsSync(join(folder, path)));
    expect(kept, "files with a credential that were kept").toEqual([]);
    for (const path of Object.keys(alike)) expect(existsSync(join(folder, path)), path).toBe(true);
    for (const kind of [
      "the ticket of an enrolment",
      "an enrolment cookie",
      "a session cookie",
      "a session token",
      "a recovery code",
    ]) {
      expect(output.includes(kind), kind).toBe(true);
    }
    const values = [ticket, SESSION_VALUE, TOKEN, typed, RECOVERY, RECOVERY.replaceAll("-", "")];
    expect(
      values.filter((value) => output.toLowerCase().includes(value.toLowerCase())).length,
      "values the scan printed",
    ).toBe(0);
  });

  it("finds a recovery code typed over several lines in a multipart field, whole up to the next part, as written and in HAR", () => {
    const groups = RECOVERY.toLowerCase().split("-");
    const boundary = "----WebKitFormBoundarySentinel4567";
    // The server reads the field whole (formData()) and drops every line break
    // between the groups (normalizeRecoveryCode).
    const body = (value: string) =>
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="code"',
        "",
        value,
        `--${boundary}`,
        'Content-Disposition: form-data; name="remember"',
        "",
        "on",
        `--${boundary}--`,
        "",
      ].join("\r\n");
    const har = (value: string) =>
      JSON.stringify({
        log: {
          entries: [
            {
              request: {
                method: "POST",
                postData: {
                  mimeType: `multipart/form-data; boundary=${boundary}`,
                  text: body(value),
                },
              },
            },
          ],
        },
      });
    const leaks: Record<string, string | Buffer> = {
      "output/a/network.har": har(groups.join("\r\n")),
      "output/b/network.har": har(groups.join("\n")),
      "output/c/network.har": har(
        `${groups.slice(0, 2).join("\r\n")}\r\n \t${groups.slice(2).join("-\r\n")}`,
      ),
      "output/d/trace.zip": zip({ "resources/post.bin": body(groups.join("\r\n")) }),
    };
    // Lines of the value that start with dashes, but are not the boundary,
    // are part of it.
    const dashed = `${groups[0]}\r\n--${groups[1]}\r\n--${groups[2]}\r\n--${groups[3]}`;
    leaks["output/f/network.har"] = har(dashed);
    leaks["output/g/trace.zip"] = zip({ "resources/post.bin": body(dashed) });
    // The longest value read whole: 400 characters.
    const padded = (length: number) => {
      const [first = "", ...others] = groups;
      const rest = others.join("\r\n");
      return `${first}\r\n${" ".repeat(length - first.length - 2 - rest.length)}${rest}`;
    };
    expect(padded(400).length).toBe(400);
    leaks["output/h/network.har"] = har(padded(400));
    // The last field of a body cut short has no next part: read to the end.
    leaks["output/e/network.har"] = har(groups.join("\r\n")).replace(/\\r\\n--[^"]*--\\r\\n/, "");
    // A field whose lines are other words is no code.
    const clean = {
      "output/clean/network.har": har("una nota\r\nsu due righe"),
      // The documented limit: past 400 characters only the first line is read.
      "output/limit/network.har": har(padded(401)),
    };
    const folder = artefact({ ...leaks, ...clean });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    const kept = Object.keys(leaks).filter((path) => existsSync(join(folder, path)));
    expect(kept, "files with a credential that were kept").toEqual([]);
    expect(existsSync(join(folder, "output/clean/network.har")), "the clean HAR").toBe(true);
    expect(existsSync(join(folder, "output/limit/network.har")), "past the limit").toBe(true);
    expect(output.includes("a recovery code"), "a recovery code").toBe(true);
    expect(
      groups.filter((group) => output.toLowerCase().includes(group)).length,
      "groups the scan printed",
    ).toBe(0);
  });

  it("finds a multipart field whose part has another header before Content-Disposition, and a raw body whose valid boundary holds a space", () => {
    const groups = RECOVERY.toLowerCase().split("-");
    // The code over several lines: only a field read whole finds it.
    const value = groups.join("\r\n");
    const body = (boundary: string, headers: string[]) =>
      [
        `--${boundary}`,
        ...headers,
        "",
        value,
        `--${boundary}`,
        'Content-Disposition: form-data; name="remember"',
        "",
        "on",
        `--${boundary}--`,
        "",
      ].join("\r\n");
    const disposition = 'Content-Disposition: form-data; name="code"';
    const har = (boundary: string, text: string) =>
      JSON.stringify({
        log: {
          entries: [
            {
              request: {
                method: "POST",
                postData: { mimeType: `multipart/form-data; boundary="${boundary}"`, text },
              },
            },
          ],
        },
      });
    const plain = "----WebKitFormBoundarySentinel4567";
    // RFC 2046: a boundary may hold spaces, but may not end with one.
    const spaced = "Sentinel boundary 4567";
    const leaks: Record<string, string | Buffer> = {
      // Another header first, in a raw body and in HAR.
      "output/a/trace.zip": zip({
        "resources/post.bin": body(plain, ["Content-Type: text/plain", disposition]),
      }),
      "output/b/network.har": har(plain, body(plain, ["Content-Type: text/plain", disposition])),
      "output/c/trace.zip": zip({
        "resources/post.bin": body(plain, [
          "Content-Type: text/plain; charset=utf-8",
          "Content-Transfer-Encoding: 8bit",
          disposition,
        ]),
      }),
      // A raw body whose boundary holds a space.
      "output/d/trace.zip": zip({ "resources/post.bin": body(spaced, [disposition]) }),
      "output/e/trace.zip": zip({
        "resources/post.bin": body(spaced, ["Content-Type: text/plain", disposition]),
      }),
    };
    const clean = {
      "output/clean/trace.zip": zip({
        "resources/post.bin": body(spaced, ["Content-Type: text/plain", disposition]).replace(
          value,
          "una nota\r\nsu due righe",
        ),
      }),
    };
    const folder = artefact({ ...leaks, ...clean });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    const kept = Object.keys(leaks).filter((path) => existsSync(join(folder, path)));
    expect(kept, "files with a credential that were kept").toEqual([]);
    expect(existsSync(join(folder, "output/clean/trace.zip")), "the clean body").toBe(true);
    expect(
      groups.filter((group) => output.toLowerCase().includes(group)).length,
      "groups the scan printed",
    ).toBe(0);
  });

  it("finds a field of a raw single-part body whose header before Content-Disposition, or Content-Disposition itself, is folded over several lines", () => {
    const groups = RECOVERY.toLowerCase().split("-");
    // The code over several lines: only a field read whole finds it.
    const value = groups.join("\r\n");
    // One part only, in a raw body: no HAR content type and no other part
    // can give the boundary away.
    const single = (boundary: string, headers: string[], content = value) =>
      [`--${boundary}`, ...headers, "", content, `--${boundary}--`, ""].join("\r\n");
    const disposition = 'Content-Disposition: form-data; name="code"';
    // RFC 5322 folding: a header continues on a line that starts with a space or a tab.
    const foldedType = ["Content-Type: text/plain;", '\tcharset="utf-8"'];
    const plain = "----WebKitFormBoundarySentinel8901";
    const spaced = "Sentinel boundary 8901";
    const leaks: Record<string, Buffer> = {
      "output/a/trace.zip": zip({
        "resources/post.bin": single(plain, [...foldedType, disposition]),
      }),
      "output/b/trace.zip": zip({
        "resources/post.bin": single(spaced, [
          "Content-Type: text/plain;",
          " charset=utf-8",
          disposition,
        ]),
      }),
      "output/c/trace.zip": zip({
        "resources/post.bin": single(plain, ["Content-Disposition: form-data;", ' name="code"']),
      }),
    };
    const clean = {
      "output/clean/trace.zip": zip({
        "resources/post.bin": single(
          plain,
          [...foldedType, disposition],
          "una nota\r\nsu due righe",
        ),
      }),
    };
    const folder = artefact({ ...leaks, ...clean });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    const kept = Object.keys(leaks).filter((path) => existsSync(join(folder, path)));
    expect(kept, "files with a credential that were kept").toEqual([]);
    expect(existsSync(join(folder, "output/clean/trace.zip")), "the clean body").toBe(true);
    expect(
      groups.filter((group) => output.toLowerCase().includes(group)).length,
      "groups the scan printed",
    ).toBe(0);
  });

  it("finds a typed recovery code with any whitespace the server drops, in entities and multipart bodies, and the ticket in a multipart body; passes a cleared cookie with a long domain", () => {
    const groups = RECOVERY.toLowerCase().split("-");
    const typed = (space: string) => groups.join(space);
    const compact = RECOVERY.replaceAll("-", "").toLowerCase();
    const boundary = "----WebKitFormBoundarySentinel0123";
    const multipart = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="ticket"',
      "",
      TICKET,
      `--${boundary}`,
      'Content-Disposition: form-data; name="code"',
      "",
      compact,
      `--${boundary}--`,
      "",
    ].join("\r\n");
    const params = (value: string) =>
      JSON.stringify({ postData: { params: [{ name: "code", value }] } });
    const leaks: Record<string, string | Buffer> = {
      // Tab and line break, as HAR and traces keep them in JSON (escaped).
      "output/a/trace.zip": zip({ "0-trace.network": params(typed("\t")) }),
      "output/b/trace.zip": zip({ "0-trace.network": params(typed("\n")) }),
      "output/c/trace.zip": zip({ "0-trace.network": params(typed("\r\n")) }),
      // Unicode spaces: written as UTF-8, escaped in JSON, and in JSON in base64.
      "output/d/page.html": `<input name="code" value="${typed("\u00a0")}">`,
      "output/e/trace.zip": zip({ "0-trace.network": params(typed("\u3000")) }),
      "output/f/trace.zip": zip({
        "0-trace.network": params(typed("\u2003")).replaceAll("\u2003", "\\u2003"),
      }),
      "output/g/trace.zip": zip({
        "0-trace.network": JSON.stringify({
          postData: {
            encoding: "base64",
            text: Buffer.from(JSON.stringify({ code: typed("\u00a0") }), "utf8").toString("base64"),
          },
        }),
      }),
      // HTML entities for the spaces.
      "output/h/page.html": `<input name="code" value="${typed("&#32;")}">`,
      "output/i/page.html": `<input name="code" value="${typed("&nbsp;")}">`,
      "output/j/page.html": `<input name="code" value="${typed("&#xA0;")}">`,
      // A form body with the spaces as typed.
      "output/k/trace.zip": zip({
        "resources/post.txt": `ticket=${"_".repeat(16)}&code=${typed(" ")}`,
      }),
      // Multipart bodies: as written, and in HAR JSON.
      "output/l/trace.zip": zip({ "resources/post.bin": multipart }),
      "output/m/trace.zip": zip({
        "0-trace.network": JSON.stringify({
          postData: { mimeType: `multipart/form-data; boundary=${boundary}`, text: multipart },
        }),
      }),
    };
    // A cookie cleared at sign-out: an empty value, and a long domain.
    const domain = "bottega-esempio-con-un-nome-lungo.example";
    const cleared = {
      "output/clean/trace.zip": zip({
        "0-trace.network": JSON.stringify({
          cookies: [
            { name: "weft.session_token", value: "", path: "/", domain, expires: 0 },
            { domain, path: "/", value: "", name: "weft.enrolment" },
          ],
          headers: [
            {
              name: "set-cookie",
              value: `weft.session_token=; Path=/; Domain=${domain}; Max-Age=0`,
            },
          ],
        }),
      }),
      "output/clean/page.html": `<p>Codice di riserva:&nbsp;scrivilo&#32;qui</p><input name="code" value="">`,
    };
    const folder = artefact({ ...leaks, ...cleared });
    const { status, output } = run(folder);
    expect(status).toBe(1);
    const kept = Object.keys(leaks).filter((path) => existsSync(join(folder, path)));
    expect(kept, "files with a credential that were kept").toEqual([]);
    for (const path of Object.keys(cleared))
      expect(existsSync(join(folder, path)), path).toBe(true);
    expect(output.includes("a recovery code"), "a recovery code").toBe(true);
    expect(output.includes("the ticket of an enrolment"), "the ticket").toBe(true);
    const values = [TICKET, compact, typed(" ")];
    expect(
      values.filter((value) => output.toLowerCase().includes(value.toLowerCase())).length,
      "values the scan printed",
    ).toBe(0);
  });

  it("covers every secret the job was given, and the names of files and zip entries", () => {
    // A variable added to the job later, under any secret-sounding name, and a
    // password inside a URL: covered without being listed anywhere.
    const added = "sentinel-value-of-a-variable-added-later";
    const inUrl = "sentinel-url-password";
    const extra = {
      WEFT_NEW_API_TOKEN: added,
      SOME_SERVICE_URL: `postgres://weft:${inUrl}@db.example/weft`,
    };
    const leaks: Record<string, string | Buffer> = {
      "report.json": JSON.stringify({ errors: [{ message: `failed with ${added}` }] }),
      "output/f/stdout.txt": `connected as weft:${inUrl}`,
      [`output/${CODE}/test-finished-1.png`]: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      "output/g/trace.zip": zip({ [`resources/${added}.txt`]: "plain text" }),
    };
    const folder = artefact({
      ...leaks,
      "output/clean/trace.zip": CLEAN["output/test-chromium/trace.zip"],
    });
    const { status, output } = run(folder, extra);
    expect(status).toBe(1);
    for (const path of Object.keys(leaks)) expect(existsSync(join(folder, path)), path).toBe(false);
    expect(existsSync(join(folder, "output/clean/trace.zip"))).toBe(true);
    expect(output).toContain("an install code in its name");
    expect(output).toMatch(/a file \(sha256 [0-9a-f]{12}\): an install code in its name/);
    for (const value of [added, inUrl, CODE]) expect(output).not.toContain(value);
  });

  it("covers URL passwords as written and as the driver decodes them, in the user part or the query", () => {
    // pg-connection-string decodes the user part's password and takes
    // `password` from the query string too; a URL it cannot parse is still
    // searched as text.
    const extra = {
      ENCODED_URL: "postgres://weft:sentinel%40encoded%2Fpw@db.example/weft",
      QUERY_URL: "postgres://weft@db.example/weft?sslmode=require&password=sentinel-query%20pw",
      INVALID_URL: "postgres://weft@db.example:notaport/weft?password=sentinel-invalid%2Bpw",
    };
    const values = [
      "sentinel%40encoded%2Fpw",
      "sentinel@encoded/pw",
      "sentinel-query%20pw",
      "sentinel-query pw",
      "sentinel-invalid%2Bpw",
      "sentinel-invalid+pw",
    ];
    const leaks = Object.fromEntries(
      values.map((value, index) => [`output/t${index}/stdout.txt`, `connected with ${value}.`]),
    );
    const folder = artefact({
      ...leaks,
      "output/clean/trace.zip": CLEAN["output/test-chromium/trace.zip"],
    });
    const { status, output } = run(folder, extra);
    expect(status).toBe(1);
    for (const path of Object.keys(leaks)) expect(existsSync(join(folder, path)), path).toBe(false);
    expect(existsSync(join(folder, "output/clean/trace.zip"))).toBe(true);
    expect(output).toContain("a secret of this run");
    for (const value of [...values, "sentinel"]) expect(output).not.toContain(value);
  });

  it("covers query secrets whole, past a literal semicolon, and under hyphenated names, in valid and invalid URLs", () => {
    // A semicolon is part of a query value, not a delimiter; `api-key` says
    // secret as much as `api_key`. Both forms of each value, in a URL the
    // parser reads and in one it refuses, which is searched as text.
    const extra = {
      SEMICOLON_URL: "postgres://weft@db.example/weft?password=ab;sentinel-semi%21pw",
      SEMICOLON_INVALID_URL:
        "postgres://weft@db.example:notaport/weft?password=cd;sentinel-semi-invalid%21pw",
      HYPHEN_URL: "postgres://weft@db.example/weft?sslmode=require&api-key=sentinel-hyphen%2Bkey",
      HYPHEN_INVALID_URL:
        "postgres://weft@db.example:notaport/weft?api-key=sentinel-hyphen-invalid%2Bkey",
    };
    const values = [
      "ab;sentinel-semi%21pw",
      "ab;sentinel-semi!pw",
      "cd;sentinel-semi-invalid%21pw",
      "cd;sentinel-semi-invalid!pw",
      "sentinel-hyphen%2Bkey",
      "sentinel-hyphen+key",
      "sentinel-hyphen-invalid%2Bkey",
      "sentinel-hyphen-invalid+key",
    ];
    const leaks = Object.fromEntries(
      values.map((value, index) => [`output/q${index}/stdout.txt`, `connected with ${value}.`]),
    );
    const folder = artefact({
      ...leaks,
      "output/clean/trace.zip": CLEAN["output/test-chromium/trace.zip"],
    });
    const { status, output } = run(folder, extra);
    expect(status).toBe(1);
    for (const path of Object.keys(leaks)) expect(existsSync(join(folder, path)), path).toBe(false);
    expect(existsSync(join(folder, "output/clean/trace.zip"))).toBe(true);
    expect(output).toContain("a secret of this run");
    for (const value of [...values, "sentinel"]) expect(output).not.toContain(value);
  });

  it("fails, so the artefact is not kept, when a folder is missing or cannot be read", () => {
    const missing = run(join(tmpdir(), "weft-no-such-artefact"));
    expect(missing.status).toBe(1);
    expect(missing.output).toContain("could not be scanned");

    const folder = artefact({ "output/locked/report.json": "{}" });
    chmodSync(join(folder, "output/locked"), 0o000);
    try {
      const locked = run(folder);
      expect(locked.status).toBe(1);
      expect(locked.output).toContain("could not be scanned");
      expect(locked.output).not.toContain("locked");
    } finally {
      chmodSync(join(folder, "output/locked"), 0o755);
    }
  });
});
