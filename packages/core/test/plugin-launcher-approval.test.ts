// SPDX-License-Identifier: AGPL-3.0-only
import { createPublicKey, generateKeyPairSync, type KeyObject, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readSignedApproval } from "../src/plugin-integrity/approval.ts";
import {
  encodePrivateTrustConfig,
  parsePrivateTrustConfig,
  readPrivateTrustConfig,
  signPrivateApproval,
} from "../src/plugin-integrity/private.ts";
import { OFFICIAL_RELEASE } from "../src/plugin-integrity/release.ts";
import {
  approvalPath,
  MAX_APPROVAL_BYTES,
  sha256,
  writeApproval,
} from "../src/plugin-runner/artefact-store.ts";
import { approvedCode, readLauncherTrust } from "../src/plugin-runner/launcher-approval.ts";
import { keyFingerprint } from "../src/plugin-runner/report-key.ts";
import { repositoryRoot } from "../src/repository-root.ts";
import {
  approveBundle,
  createTestSigners,
  readTestSigners,
  testApproval,
} from "./barrier/test-approval.ts";

const digest = sha256(Buffer.from("reviewed code"));
const other = sha256(Buffer.from("code that nobody reviewed"));
const uid = process.getuid?.() ?? 0;
const key = () => generateKeyPairSync("ed25519").privateKey;
let root: string;
let store: string;
let path: string;
let reviewer: KeyObject;
let publisher: KeyObject;

/** What an installation writes: the trusted keys, without the mark of a test. */
const trustText = (patch: Partial<Parameters<typeof encodePrivateTrustConfig>[0]> = {}) =>
  encodePrivateTrustConfig({
    reviewerActive: createPublicKey(reviewer),
    publishers: { bottega: [createPublicKey(publisher)] },
    ...patch,
  });
const signed = (codeDigest: string | null, by = reviewer, publisherKey = publisher) => {
  const now = Date.now();
  return signPrivateApproval(
    {
      schema: 1,
      companyId: randomUUID(),
      pluginId: "com.example.panels",
      publisher: "bottega",
      version: "1.0.0",
      publisherKey: keyFingerprint(createPublicKey(publisherKey)),
      packageDigest: other,
      codeDigest,
      reviewMode: "manual",
      // An old approval: the launcher does not judge its age.
      issuedAt: new Date(now - 90 * 86_400_000).toISOString(),
      expiresAt: new Date(now - 89 * 86_400_000).toISOString(),
    },
    by,
  );
};
const runs = (codeDigest = digest, owner = uid) =>
  approvedCode(store, codeDigest, { path, test: false }, owner);
const put = (value: unknown) =>
  writeFile(approvalPath(store, digest), typeof value === "string" ? value : JSON.stringify(value));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "weft-launcher-approval-"));
  store = join(root, "store");
  await mkdir(store);
  path = join(root, "private-plugin-keys.json");
  reviewer = key();
  publisher = key();
  await writeFile(path, trustText(), { mode: 0o644 });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("runs only code whose exact digest a trusted reviewer signed", async () => {
  expect(await runs()).toBe(false);
  await put(signed(digest));
  expect(await runs()).toBe(true);
  // The review of one bundle placed beside another one.
  await writeFile(approvalPath(store, other), JSON.stringify(signed(digest)));
  expect(await runs(other)).toBe(false);
  for (const value of [signed(other), signed(null), signed(digest, key())]) {
    await put(value);
    expect(await runs()).toBe(false);
  }
  const { approval, ...rest } = signed(other);
  await put({ approval: { ...approval, codeDigest: digest }, ...rest });
  expect(await runs(), "a changed claim keeps no signature").toBe(false);
});

it("reads the approval as hostile input", async () => {
  const good = signed(digest);
  const text = JSON.stringify(good);
  for (const value of [
    "",
    "null",
    "{",
    [good],
    { ...good, more: true },
    { ...good, approval: { ...good.approval, more: true } },
    { ...good, signature: `${good.signature} ` },
    `${text}${" ".repeat(MAX_APPROVAL_BYTES)}`,
  ]) {
    await put(value);
    expect(await runs(), JSON.stringify(value).slice(0, 80)).toBe(false);
  }
  await writeFile(approvalPath(store, digest), Buffer.concat([Buffer.from(text), Buffer.of(0xff)]));
  expect(await runs(), "not UTF-8").toBe(false);
  // JSON keeps the last of two equal names, so only the decoder sees the byte in the first one.
  const twice = (first: Buffer) =>
    writeFile(
      approvalPath(store, digest),
      Buffer.concat([Buffer.from('{"signature":"'), first, Buffer.from(`",${text.slice(1)}`)]),
    );
  await twice(Buffer.from("x"));
  expect(await runs(), "the last name counts").toBe(true);
  await twice(Buffer.of(0xff));
  expect(await runs(), "not UTF-8 in a name that does not count").toBe(false);
  await rm(approvalPath(store, digest));
  const elsewhere = join(root, "elsewhere.json");
  await writeFile(elsewhere, text);
  await symlink(elsewhere, approvalPath(store, digest));
  expect(await runs(), "a link").toBe(false);
  await rm(approvalPath(store, digest));
  await mkdir(approvalPath(store, digest));
  expect(await runs(), "a directory").toBe(false);
});

it("stops when the reviewer is revoked or the publisher key is withdrawn, at the next run", async () => {
  await put(signed(digest));
  expect(await runs()).toBe(true);
  const next = createPublicKey(key());
  const replace = async (text: string) => {
    // The launcher refuses a file the group can write, which a umask of 002 would give.
    await writeFile(`${path}.new`, text, { mode: 0o644 });
    await rename(`${path}.new`, path);
  };
  await replace(trustText({ reviewerActive: next, reviewerRetired: [createPublicKey(reviewer)] }));
  expect(await runs(), "a retired reviewer keeps what it signed").toBe(true);
  await replace(trustText({ reviewerActive: next, reviewerRevoked: [createPublicKey(reviewer)] }));
  expect(await runs(), "revoked").toBe(false);
  await replace(trustText({ reviewerActive: next }));
  expect(await runs(), "unknown").toBe(false);
  await replace(trustText({ publishers: { bottega: [next] } }));
  expect(await runs(), "publisher key withdrawn").toBe(false);
  await replace(trustText({ publishers: { altri: [createPublicKey(publisher)] } }));
  expect(await runs(), "the key of another publisher").toBe(false);
  await replace(trustText());
  expect(await runs()).toBe(true);
});

it("refuses a revoked reviewer also in keys that no parser checked", () => {
  const keys = parsePrivateTrustConfig(trustText());
  const review = signed(digest);
  expect(readSignedApproval(review, keys, "runtime")).toEqual(review);
  for (const mode of ["install", "runtime"] as const)
    expect(
      readSignedApproval(
        review,
        { ...keys, reviewers: { ...keys.reviewers, revoked: [createPublicKey(reviewer)] } },
        mode,
      ),
    ).toBeNull();
});

it("runs only official code without a trust file that root alone can write", async () => {
  const official = OFFICIAL_RELEASE.flatMap(
    ({ files }: { files: Readonly<Record<string, string>> }) => files["plugin.mjs"] ?? [],
  );
  expect(official.length).toBeGreaterThan(0);
  await put(signed(digest));
  const only = async (label: string) => {
    expect(await runs(), label).toBe(false);
    for (const code of official) expect(await runs(code), label).toBe(true);
  };
  // The same readable file, when it belongs to somebody who is not root.
  expect(await runs(digest, uid + 1), "another owner").toBe(false);
  await chmod(path, 0o664);
  await only("the group can write");
  await chmod(path, 0o646);
  await only("everyone can write");
  await chmod(path, 0o644);
  await link(path, join(root, "second-name"));
  await only("two names");
  await rm(join(root, "second-name"));
  expect(await runs()).toBe(true);
  await writeFile(path, "{}");
  await only("not a trust file");
  await rm(path);
  await only("missing");
  await writeFile(join(root, "keys"), trustText());
  await symlink(join(root, "keys"), path);
  await only("a link");
  expect(await approvedCode(store, digest, undefined, uid)).toBe(false);
  expect(await approvedCode(store, official[0] ?? "", undefined, uid)).toBe(true);
});

it("never accepts a test trust file in an installation, nor the other way round", async () => {
  const { trust, signers } = createTestSigners();
  await writeFile(path, trust);
  await approveBundle(store, digest, readTestSigners(signers));
  expect(await approvedCode(store, digest, { path, test: true }, uid)).toBe(true);
  expect(await runs()).toBe(false);
  expect(await readLauncherTrust({ path, test: false }, uid)).toBeNull();
  expect(await readPrivateTrustConfig(path)).toBeNull();
  expect(() => parsePrivateTrustConfig(trust)).toThrow();
  expect(testApproval(other, readTestSigners(signers))).toContain(other);
  await writeFile(path, trustText());
  await put(signed(digest));
  expect(await runs()).toBe(true);
  expect(await approvedCode(store, digest, { path, test: true }, uid)).toBe(false);
});

it("writes the approval beside the bundle, and again only when it changed", async () => {
  const first = signed(digest);
  await writeApproval(store, digest, first, repositoryRoot());
  const file = approvalPath(store, digest);
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(first);
  // The store respects the writer’s umask. The root launcher can read an owner-only approval.
  expect((await stat(file)).mode & 0o777).toBe(0o444 & ~process.umask());
  const { ino } = await stat(file);
  await writeApproval(store, digest, first, repositoryRoot());
  expect((await stat(file)).ino).toBe(ino);
  const second = signed(digest);
  await writeApproval(store, digest, second, repositoryRoot());
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(second);
  expect(await runs()).toBe(true);
  await expect(
    writeApproval(store, digest, "x".repeat(MAX_APPROVAL_BYTES), repositoryRoot()),
  ).rejects.toThrow("Invalid approval size");
  await expect(writeApproval(store, "../escape", first, repositoryRoot())).rejects.toThrow();
  await expect(writeApproval(repositoryRoot(), digest, first, repositoryRoot())).rejects.toThrow(
    "outside the repository",
  );
});
