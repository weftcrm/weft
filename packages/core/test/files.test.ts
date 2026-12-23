// SPDX-License-Identifier: AGPL-3.0-only
// Files without a database (slice S23). Paths, sniffed types, names, download
// headers, the upload cap and capability tokens. The root is a temporary
// directory this file creates. Nothing here sets WEFT_FILE_ROOT.
import { createHash } from "node:crypto";
import * as fsPromises from "node:fs/promises";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { originalMediaType } from "../src/file-limits.ts";
import {
  assertFileRoot,
  attachmentHeaders,
  capabilityTokenHash,
  cleanFileName,
  FILE_LIMITS,
  FileInputError,
  FileStoreError,
  fileObjectPath,
  mediaTypeOf,
  newCapabilityToken,
  receiveContactUpload,
} from "../src/index.ts";

vi.mock("node:fs/promises", { spy: true });

const company = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "weft-s23-"));
});

afterAll(async () => {
  if (root !== undefined) await rm(root, { recursive: true, force: true });
});

function sha(): Buffer {
  return createHash("sha256").update("weft-file-path").digest();
}

function multipart(
  filename: string,
  bytes: Uint8Array,
): { contentType: string; chunks: AsyncIterable<Uint8Array> } {
  const boundary = "weftS23bound";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  async function* chunks() {
    yield head;
    const step = 64 * 1024;
    for (let at = 0; at < bytes.length; at += step) {
      yield bytes.subarray(at, Math.min(at + step, bytes.length));
    }
    yield tail;
  }
  return { contentType: `multipart/form-data; boundary=${boundary}`, chunks: chunks() };
}

function pdf(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  bytes.set(Buffer.from("%PDF-1.4\n"), 0);
  return bytes;
}

it("file paths come only from a company id and a sha256, never from a file name", async () => {
  const digest = sha();
  const hex = digest.toString("hex");
  const objectPath = fileObjectPath(root, company, digest);
  expect(objectPath).toBe(path.join(root, company, hex));
  expect(path.basename(objectPath)).toBe(hex);
  const nasty = "../../etc/passwd";
  const stored = await receiveContactUpload(
    multipart(nasty, Buffer.from("%PDF-1.4\n")).chunks,
    multipart(nasty, Buffer.alloc(0)).contentType,
    { root },
  );
  expect(path.basename(stored.tempPath)).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  expect(stored.tempPath.includes("passwd")).toBe(false);
  expect(stored.displayName).toBe("....etcpasswd");
  expect(fileObjectPath(root, company, stored.sha256).includes(stored.displayName)).toBe(false);
  await rm(stored.tempPath, { force: true });
});

it("file paths refuse a name, a traversal or a root that is not absolute", () => {
  expect(() => assertFileRoot("files")).toThrow(FileStoreError);
  expect(() => assertFileRoot("/tmp/weft/../../etc")).toThrow(FileStoreError);
  expect(() => fileObjectPath(root, "Anna", sha())).toThrow(FileStoreError);
  expect(() => fileObjectPath(root, company, Buffer.from("abcd"))).toThrow(FileStoreError);
  expect(() => fileObjectPath("files", company, sha())).toThrow(FileStoreError);
});

it("file types come from the magic bytes, and HTML and SVG are refused", async () => {
  expect(mediaTypeOf(Buffer.from("%PDF-1.4"))).toBe("application/pdf");
  expect(mediaTypeOf(Buffer.from([0xff, 0xd8, 0xff]))).toBe("image/jpeg");
  expect(mediaTypeOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(
    "image/png",
  );
  expect(mediaTypeOf(Buffer.from("<!DOCTYPE html>"))).toBe("unknown");
  expect(mediaTypeOf(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBe(
    "unknown",
  );
  expect(mediaTypeOf(Buffer.from("%PD"))).toBe("short");
  const html = Buffer.from("<!DOCTYPE html><html></html>");
  const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
  await expect(
    receiveContactUpload(multipart("page.html", html).chunks, typeOf(), { root }),
  ).rejects.toMatchObject({
    problem: "type",
  });
  await expect(
    receiveContactUpload(multipart("mark.svg", svg).chunks, typeOf(), { root }),
  ).rejects.toMatchObject({
    problem: "type",
  });
});

it("file names drop controls and slashes the way the database does", () => {
  expect(cleanFileName("  a/b\\c\u0000d\u007f  ")).toBe("abcd");
  expect(cleanFileName(`a${"x".repeat(118)}b`)).toHaveLength(120);
  expect(cleanFileName("a\u0080b")).toBe("a\u0080b");
  expect(() => cleanFileName("x".repeat(121))).toThrow(FileInputError);
  expect(() => cleanFileName("   ")).toThrow(FileInputError);
  expect(() => cleanFileName("\n")).toThrow(FileInputError);
});

it("download headers are an attachment of an allowed type, and never inline", () => {
  const headers = attachmentHeaders("application/pdf", 'scheda "annuale".pdf');
  expect(headers["content-type"]).toBe("application/pdf");
  expect(headers["content-disposition"]).toBe(
    "attachment; filename=\"scheda _annuale_.pdf\"; filename*=UTF-8''scheda%20%22annuale%22.pdf",
  );
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["cache-control"]).toBe("no-store");
  expect(headers["content-disposition"].includes("inline")).toBe(false);
  expect(() => attachmentHeaders("text/html", "page.html")).toThrow(FileInputError);
  expect(() => attachmentHeaders("image/svg+xml", "mark.svg")).toThrow(FileInputError);
});

it("an upload stops at one byte past 8 MB and counts the bytes it received", async () => {
  const exact = pdf(FILE_LIMITS.maxBytes);
  const stored = await receiveContactUpload(multipart("esatto.pdf", exact).chunks, typeOf(), {
    root,
    contentLength: 10,
  });
  expect(stored.byteSize).toBe(FILE_LIMITS.maxBytes);
  expect(stored.mediaType).toBe("application/pdf");
  expect((await stat(stored.tempPath)).size).toBe(FILE_LIMITS.maxBytes);
  await rm(stored.tempPath, { force: true });

  const over = pdf(FILE_LIMITS.maxBytes + 1);
  const before = new Set(await readdir(path.join(root, "tmp")));
  await expect(
    receiveContactUpload(multipart("grande.pdf", over).chunks, typeOf(), { root }),
  ).rejects.toMatchObject({ problem: "too_big" });
  const after = await readdir(path.join(root, "tmp"));
  expect(after.filter((name) => !before.has(name))).toEqual([]);

  const unread: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          throw new Error("the body was read");
        },
      };
    },
  };
  await expect(
    receiveContactUpload(unread, typeOf(), {
      root,
      contentLength: FILE_LIMITS.maxBytes + FILE_LIMITS.uploadOverhead + 1,
    }),
  ).rejects.toMatchObject({ problem: "too_big" });
}, 60_000);

function typeOf(): string {
  return "multipart/form-data; boundary=weftS23bound";
}

it("a capability token is 32 bytes, and only its hash is kept", () => {
  const issued = newCapabilityToken();
  if (issued.token.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(issued.token)) {
    throw new Error("capability token is not 43 base64url characters");
  }
  expect(issued.hash).toEqual(createHash("sha256").update(issued.token, "utf8").digest());
  expect(issued.hash).toHaveLength(32);
  expect(issued.hash.equals(Buffer.from(issued.token))).toBe(false);
  const dummy = capabilityTokenHash("not-a-token");
  expect(capabilityTokenHash("")).toEqual(dummy);
  expect(capabilityTokenHash("a".repeat(10_000))).toEqual(dummy);
  expect(dummy).toHaveLength(32);
  expect(capabilityTokenHash(issued.token)).toEqual(issued.hash);
});

it("an upload that ends before the closing delimiter is refused", async () => {
  const boundary = "weftS23bound";
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n`;
  const body = Buffer.from("%PDF-1.4\n");
  async function* once(bytes: Buffer) {
    yield bytes;
  }
  const cases = [
    Buffer.alloc(0),
    Buffer.from(head),
    Buffer.from(`${head}\r\n${body.toString("utf8")}`),
    Buffer.from(`${head}\r\n${body.toString("utf8")}\r\n--${boundary}`),
  ];
  for (const bytes of cases) {
    await expect(
      receiveContactUpload(once(bytes), `multipart/form-data; boundary=${boundary}`, { root }),
    ).rejects.toMatchObject({ problem: "malformed" });
  }
  const complete = Buffer.from(`${head}\r\n${body.toString("utf8")}\r\n--${boundary}--\r\n`);
  async function* split() {
    for (const byte of complete) yield Buffer.from([byte]);
  }
  const stored = await receiveContactUpload(split(), `multipart/form-data; boundary=${boundary}`, {
    root,
  });
  expect(stored.byteSize).toBe(body.length);
  expect(stored.mediaType).toBe("application/pdf");
  await rm(stored.tempPath, { force: true });
});

it("a body past the upload cap is too big before it ends, and a long preamble is still malformed", async () => {
  const cap = FILE_LIMITS.maxBytes + FILE_LIMITS.uploadOverhead;
  const chunk = Buffer.alloc(64 * 1024);
  let sent = 0;
  let extra = false;
  async function* flood() {
    while (sent < cap + 1) {
      const size = Math.min(chunk.length, cap + 1 - sent);
      sent += size;
      yield chunk.subarray(0, size);
    }
    extra = true;
    yield chunk;
  }
  await expect(receiveContactUpload(flood(), typeOf(), { root })).rejects.toMatchObject({
    problem: "too_big",
  });
  expect(extra).toBe(false);
  expect(sent).toBe(cap + 1);

  const boundary = "weftS23bound";
  const pad = Buffer.alloc(FILE_LIMITS.headerCap + 1);
  pad.set(Buffer.from("\r\n"), pad.length - 2);
  const file = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n\r\n%PDF-1.4\n\r\n--${boundary}--\r\n`,
  );
  async function* padded() {
    yield pad;
    yield file;
  }
  await expect(receiveContactUpload(padded(), typeOf(), { root })).rejects.toMatchObject({
    problem: "malformed",
  });
});

it("the file proxy skips the upload and the download", async () => {
  const proxy = await readFile(new URL("../../../apps/web/proxy.ts", import.meta.url), "utf8");
  const matched = proxy.match(/matcher:\s*\[\s*"([^"]+)",?\s*\]/);
  const pattern = matched?.[1];
  if (pattern === undefined || !pattern.startsWith("/")) {
    throw new Error("the file proxy matcher is missing");
  }
  // Next compiles this source as one full path. An unanchored search matches a
  // later slash and hides whether the exclusion is real.
  const re = new RegExp(`^${pattern}$`);
  const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  expect(re.test(`/contacts/${id}/files`)).toBe(false);
  expect(re.test(`/vendite/quotes/${id}/accept`)).toBe(false);
  expect(re.test(`/vendite/quotes/${id}`)).toBe(true);
  expect(re.test("/files/c/download")).toBe(false);
  expect(re.test("/files/s/download")).toBe(false);
  expect(re.test("/files/s/preview")).toBe(false);
  expect(re.test("/files/s")).toBe(true);
  expect(re.test("/api/auth/session")).toBe(false);
  expect(re.test("/contacts")).toBe(true);
});

it("the app mounts only its company and retention mounts both file volumes", async () => {
  const compose = await readFile(
    new URL("../../../deploy/test-server/compose.yaml", import.meta.url),
    "utf8",
  );
  const slice = (start: string, end: string) => {
    const at = compose.indexOf(start);
    const to = compose.indexOf(end, at + start.length);
    if (at < 0 || to < 0) throw new Error(`compose has no ${start}`);
    return compose.slice(at, to);
  };
  const app = slice("\n  app:\n", "\n  edge:\n");
  const retain = slice("\n  retain:\n", "\n  work:\n");
  const work = slice("\n  work:\n", "\nvolumes:\n");
  expect(app).not.toContain("file_objects:/var/lib/weft/files\n");
  expect(app).toContain("subpath: ${WEFT_COMPANY_ID");
  expect(app).toContain("file_tmp:/var/lib/weft/files/tmp\n");
  expect(retain).toContain("file_objects:/var/lib/weft/files\n");
  expect(retain).toContain("file_tmp:/var/lib/weft/files/tmp\n");
  expect(work).toContain("file_objects:/var/lib/weft/files\n");
  expect(work.includes("file_tmp")).toBe(false);
  expect(work).not.toContain("profiles:");
  expect(work).toContain("WEFT_VAPID_PRIVATE_KEY");
  expect(app).toContain("WEFT_VAPID_PUBLIC_KEY");
  expect(app).not.toContain("WEFT_VAPID_PRIVATE_KEY");
});

it("file retention starts without mail settings", async () => {
  const cli = await readFile(new URL("../src/cli.ts", import.meta.url), "utf8");
  const at = cli.indexOf('case "retain"');
  const retain = cli.slice(at, cli.indexOf("default:", at));
  expect(retain.includes("mailFromEnvironment")).toBe(false);
  expect(retain.includes("sweepStoredFiles")).toBe(true);
  expect(retain.includes('throw new Error("file retention could not finish")')).toBe(true);
  const install = await readFile(
    new URL("../../../deploy/test-server/install.sh", import.meta.url),
    "utf8",
  );
  expect(install.includes("migrate --through=24")).toBe(true);
  expect(install.includes("services=(app edge retain work mcp)")).toBe(true);
  // Every process that connects as weft_jobs (work and, since S23, retain)
  // stops after the partial migration and before the last one.
  const stop = install.indexOf("for service in work retain");
  expect(stop).toBeGreaterThan(install.indexOf("migrate --through=24"));
  expect(stop).toBeLessThan(install.lastIndexOf("node src/cli.ts migrate"));
  const command = install.indexOf('compose stop "$service"', stop);
  expect(command).toBeGreaterThan(stop);
  expect(command).toBeLessThan(install.lastIndexOf("node src/cli.ts migrate"));
  const installed = await readFile(
    new URL("../../../apps/web/test/install/check-installed.ts", import.meta.url),
    "utf8",
  );
  const proof = installed.slice(
    installed.indexOf("the stored bytes are on the files volume"),
    installed.indexOf("retention removed the file that had an expired link"),
  );
  expect(proof.includes('id", "-u"')).toBe(true);
  expect(proof.includes("chown")).toBe(true);
});

it("migration 0024 grants nothing and 0025 grants file retention", async () => {
  const created = await readFile(new URL("../migrations/0024_files.sql", import.meta.url), "utf8");
  const granted = await readFile(
    new URL("../migrations/0025_file_grants.sql", import.meta.url),
    "utf8",
  );
  expect(created.split("\n").some((line) => /^\s*grant\b/i.test(line))).toBe(false);
  expect(granted).toContain("grant execute on function weft.file_reap(integer) to weft_jobs;");
});

it("upload cleanup failures preserve the mapped refusal", async () => {
  const unlink = vi.mocked(fsPromises.unlink);
  try {
    for (const code of ["EROFS", "EACCES"]) {
      unlink.mockRejectedValueOnce(Object.assign(new Error("cleanup failed"), { code }));
      const upload = multipart("wrong.pdf", Buffer.from("plain text"));
      await expect(
        receiveContactUpload(upload.chunks, upload.contentType, { root }),
      ).rejects.toMatchObject({ name: "FileInputError", problem: "type" });
    }
  } finally {
    unlink.mockRestore();
  }
});

it("keeps historical binaries opaque without broadening uploads", () => {
  const opaque = new Uint8Array(FILE_LIMITS.maxBytes);
  expect(mediaTypeOf(opaque)).toBe("unknown");
  expect(originalMediaType(opaque)).toBe("application/octet-stream");
  expect(originalMediaType(Buffer.from("%PDF-1.4"))).toBe("application/pdf");
  expect(() => originalMediaType(new Uint8Array())).toThrow("file_empty");
  expect(originalMediaType(new Uint8Array(opaque.length + 1))).toBe("application/octet-stream");
  expect(FILE_LIMITS.maxBytes).toBe(8_388_608);
});
