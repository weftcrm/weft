// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync, type KeyObject, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  computeConsentDigest,
  computePackageDigest,
  createPrivatePluginPackage,
  encodePrivateTrustConfig,
  inspectPrivatePluginPackage,
  MAX_APPROVAL_WINDOW_MS,
  parsePrivateTrustConfig,
  readPrivateTrustConfig,
  verifyPrivatePluginPackage,
  verifyStoredManifestBinding,
  verifyStoredPrivateApproval,
} from "../src/plugin-integrity/private.ts";
import {
  ArtefactMismatch,
  artefactPath,
  assertExternalArtefactStore,
  sha256,
  verifyStoredArtefact,
  writeArtefact,
} from "../src/plugin-runner/artefact-store.ts";
import { repositoryRoot } from "../src/repository-root.ts";

const COMPANY_A = randomUUID();
const COMPANY_B = randomUUID();

const SAMPLE_MANIFEST = JSON.stringify({
  format: 2,
  id: "com.example.bottega.shelf",
  version: "1.0.0",
  publisher: "bottega",
  engines: { weft: ">=0.1.0 <1.0.0" },
  requiresCapabilities: {},
  providesCapabilities: {},
  data: {
    adds: { recordTypes: ["bottega.shelf"] },
    grants: [{ resource: "core.contact", op: "read", fields: ["name"] }],
    export: false,
    search: [],
  },
  actions: [],
  events: { emits: [], subscribes: [] },
  ui: [
    {
      slot: "contact.detail.tab",
      kind: "declarative",
      view: "./views/shelf.json",
      content: {
        title: { en: "Shelf", it: "Scaffale" },
        messages: {
          en: { empty: "Private shelf view." },
          it: { empty: "Vista privata dello scaffale." },
        },
        blocks: [{ component: "list", label: "empty", items: [], empty: "empty" }],
      },
    },
  ],
  jobs: [],
});

const SAMPLE_CODE = "export function handle() { return { ok: true }; }\n";

let workdir: string;
let publisherKeyPair: { publicKey: KeyObject; privateKey: KeyObject };
let reviewerKeyPair: { publicKey: KeyObject; privateKey: KeyObject };
let retiredReviewerKeyPair: { publicKey: KeyObject; privateKey: KeyObject };

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), "weft-private-plugin-test-"));
  publisherKeyPair = generateKeyPairSync("ed25519");
  reviewerKeyPair = generateKeyPairSync("ed25519");
  retiredReviewerKeyPair = generateKeyPairSync("ed25519");
});

afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

function trustConfig() {
  return parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewerKeyPair.publicKey,
      reviewerRetired: [retiredReviewerKeyPair.publicKey],
      publishers: {
        bottega: [publisherKeyPair.publicKey],
      },
    }),
  );
}

it("verifies publisher identity, permissions, digest and company approval", async () => {
  const trust = trustConfig();
  const trustFile = join(workdir, "trust.json");
  await writeFile(
    trustFile,
    encodePrivateTrustConfig({
      reviewerActive: reviewerKeyPair.publicKey,
      reviewerRetired: [retiredReviewerKeyPair.publicKey],
      publishers: {
        bottega: [publisherKeyPair.publicKey],
      },
    }),
  );
  expect(await readPrivateTrustConfig(trustFile)).not.toBeNull();

  const now = new Date("2026-12-20T12:00:00.000Z");
  const pkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": SAMPLE_MANIFEST, "plugin.mjs": SAMPLE_CODE },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
    reviewMode: "manual",
    issuedAt: now,
  });
  const raw = JSON.stringify(pkg);

  const inspectedEn = inspectPrivatePluginPackage(raw, COMPANY_A, trust, "en", { now });
  expect(inspectedEn.ok).toBe(true);
  if (!inspectedEn.ok) return;
  expect(inspectedEn.preview.pluginId).toBe("com.example.bottega.shelf");
  expect(inspectedEn.preview.publisher).toBe("bottega");
  expect(inspectedEn.preview.reviewMode).toBe("manual");
  expect(inspectedEn.preview.hasCode).toBe(true);
  expect(inspectedEn.preview.codeDigest).toBe(sha256(SAMPLE_CODE));
  expect(inspectedEn.preview.permissions).toContain("bottega");
  expect(inspectedEn.preview.permissions).toContain("name");

  const inspectedIt = inspectPrivatePluginPackage(raw, COMPANY_A, trust, "it", { now });
  expect(inspectedIt.ok).toBe(true);
  if (!inspectedIt.ok) return;
  expect(inspectedIt.preview.permissions).toContain("nome");
  expect(inspectedIt.preview.consentDigest).toBe(
    computeConsentDigest({
      companyId: COMPANY_A,
      pluginId: "com.example.bottega.shelf",
      publisher: "bottega",
      version: "1.0.0",
      publisherKey: inspectedEn.preview.publisherKey,
      packageDigest: inspectedEn.preview.packageDigest,
    }),
  );

  // Company-scoped approval ("visto per azienda") refuses another company.
  expect(verifyPrivatePluginPackage(raw, COMPANY_B, trust, { now })).toEqual({
    ok: false,
    answer: "private_company_mismatch",
  });
});

it("refuses tampered artefacts, untrusted publishers, bad signatures and expired approvals", () => {
  const trust = trustConfig();
  const now = new Date("2026-12-20T12:00:00.000Z");
  const pkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": SAMPLE_MANIFEST, "plugin.mjs": SAMPLE_CODE },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
    issuedAt: now,
  });

  // Tampered code artefact fails digest verification.
  const tamperedCode = {
    ...pkg,
    files: {
      ...pkg.files,
      "plugin.mjs": Buffer.from(SAMPLE_CODE.replace("true", "false")).toString("base64"),
    },
  };
  expect(
    verifyPrivatePluginPackage(JSON.stringify(tamperedCode), COMPANY_A, trust, { now }),
  ).toEqual({ ok: false, answer: "private_digest_mismatch" });

  // Foreign publisher key is refused as untrusted.
  const stranger = generateKeyPairSync("ed25519");
  const untrustedPkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": SAMPLE_MANIFEST },
    publisherPrivateKey: stranger.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
    issuedAt: now,
  });
  expect(
    verifyPrivatePluginPackage(JSON.stringify(untrustedPkg), COMPANY_A, trust, { now }),
  ).toEqual({ ok: false, answer: "private_publisher_untrusted" });

  // Altered publisher signature is refused.
  const badSigBytes = Buffer.from(pkg.publisherSignature.signature, "base64");
  badSigBytes[0] = (badSigBytes[0] ?? 0) ^ 0xff;
  const badSigPkg = {
    ...pkg,
    publisherSignature: {
      ...pkg.publisherSignature,
      signature: badSigBytes.toString("base64"),
    },
  };
  expect(verifyPrivatePluginPackage(JSON.stringify(badSigPkg), COMPANY_A, trust, { now })).toEqual({
    ok: false,
    answer: "private_signature_invalid",
  });

  // Expired 7-day offline activation window is refused on install,
  // while already-installed runtime verification keeps working offline.
  const afterEightDays = new Date(now.getTime() + MAX_APPROVAL_WINDOW_MS + 60_000);
  expect(
    verifyPrivatePluginPackage(JSON.stringify(pkg), COMPANY_A, trust, { now: afterEightDays }),
  ).toEqual({
    ok: false,
    answer: "private_approval_expired",
  });
  const runtimeCheck = verifyStoredPrivateApproval(
    pkg.approval,
    {
      companyId: COMPANY_A,
      pluginId: "com.example.bottega.shelf",
      publisher: "bottega",
      version: "1.0.0",
      publisherKey: pkg.publisherSignature.key,
      packageDigest: pkg.packageDigest,
      codeDigest: pkg.digests["plugin.mjs"] ?? null,
    },
    trust,
    { mode: "runtime", now: afterEightDays },
  );
  expect(runtimeCheck.ok).toBe(true);

  // Approval signed by retired reviewer key is refused for new install,
  // but still valid for already-installed runtime loads.
  const retiredPkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": SAMPLE_MANIFEST },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: retiredReviewerKeyPair.privateKey,
    issuedAt: now,
  });
  expect(verifyPrivatePluginPackage(JSON.stringify(retiredPkg), COMPANY_A, trust, { now })).toEqual(
    {
      ok: false,
      answer: "private_approval_invalid",
    },
  );
  expect(
    verifyStoredPrivateApproval(
      retiredPkg.approval,
      {
        companyId: COMPANY_A,
        pluginId: "com.example.bottega.shelf",
        publisher: "bottega",
        version: "1.0.0",
        publisherKey: retiredPkg.publisherSignature.key,
        packageDigest: retiredPkg.packageDigest,
        codeDigest: null,
      },
      trust,
      { mode: "runtime", now },
    ).ok,
  ).toBe(true);

  const revoked = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewerKeyPair.publicKey,
      reviewerRevoked: [retiredReviewerKeyPair.publicKey],
      publishers: { bottega: [publisherKeyPair.publicKey] },
    }),
  );
  expect(
    verifyStoredPrivateApproval(
      retiredPkg.approval,
      {
        companyId: COMPANY_A,
        pluginId: "com.example.bottega.shelf",
        publisher: "bottega",
        version: "1.0.0",
        publisherKey: retiredPkg.publisherSignature.key,
        packageDigest: retiredPkg.packageDigest,
        codeDigest: null,
      },
      revoked,
      { mode: "runtime", now },
    ).ok,
  ).toBe(false);

  // Missing trust configuration fails closed.
  expect(verifyPrivatePluginPackage(JSON.stringify(pkg), COMPANY_A, null, { now })).toEqual({
    ok: false,
    answer: "private_trust_unavailable",
  });

  // Recalculated file digest and packageDigest without re-signing must fail publisher signature.
  const alteredCode = SAMPLE_CODE.replace("true", "false");
  const alteredDigests = { ...pkg.digests, "plugin.mjs": sha256(alteredCode) };
  const recalculated = {
    ...pkg,
    files: { ...pkg.files, "plugin.mjs": Buffer.from(alteredCode).toString("base64") },
    digests: alteredDigests,
    packageDigest: computePackageDigest(alteredDigests),
  };
  expect(
    verifyPrivatePluginPackage(JSON.stringify(recalculated), COMPANY_A, trust, { now }),
  ).toEqual({ ok: false, answer: "private_signature_invalid" });

  // Key of another registered publisher is refused for publisher "bottega".
  const otherPublisher = generateKeyPairSync("ed25519");
  const multiTrust = parsePrivateTrustConfig(
    encodePrivateTrustConfig({
      reviewerActive: reviewerKeyPair.publicKey,
      publishers: {
        bottega: [publisherKeyPair.publicKey],
        officina: [otherPublisher.publicKey],
      },
    }),
  );
  const wrongRegisteredPkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": SAMPLE_MANIFEST },
    publisherPrivateKey: otherPublisher.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
    issuedAt: now,
  });
  expect(
    verifyPrivatePluginPackage(JSON.stringify(wrongRegisteredPkg), COMPANY_A, multiTrust, { now }),
  ).toEqual({ ok: false, answer: "private_publisher_untrusted" });

  // Approval transplanted from another plugin ID or another version fails identity check.
  const otherVersionManifest = JSON.stringify({
    ...JSON.parse(SAMPLE_MANIFEST),
    version: "1.0.1",
  });
  const otherVersionPkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": otherVersionManifest, "plugin.mjs": SAMPLE_CODE },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
    issuedAt: now,
  });
  const transplantedVersion = { ...pkg, approval: otherVersionPkg.approval };
  expect(
    verifyPrivatePluginPackage(JSON.stringify(transplantedVersion), COMPANY_A, trust, { now }),
  ).toEqual({ ok: false, answer: "private_identity_mismatch" });

  const otherIdManifest = JSON.stringify({
    ...JSON.parse(SAMPLE_MANIFEST),
    id: "com.example.bottega.counter",
  });
  const otherIdPkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": otherIdManifest, "plugin.mjs": SAMPLE_CODE },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
    issuedAt: now,
  });
  const transplantedId = { ...pkg, approval: otherIdPkg.approval };
  expect(
    verifyPrivatePluginPackage(JSON.stringify(transplantedId), COMPANY_A, trust, { now }),
  ).toEqual({ ok: false, answer: "private_identity_mismatch" });

  // Modifying companyId inside a signed approval invalidates the reviewer signature.
  const forgedCompanyApproval = {
    ...pkg,
    approval: {
      ...pkg.approval,
      approval: { ...pkg.approval.approval, companyId: COMPANY_B },
    },
  };
  expect(
    verifyPrivatePluginPackage(JSON.stringify(forgedCompanyApproval), COMPANY_B, trust, { now }),
  ).toEqual({ ok: false, answer: "private_approval_invalid" });

  // Inventory with path traversal or case-colliding paths is refused.
  const traversalPkg = {
    ...pkg,
    inventory: ["../escape.mjs", "manifest.json"],
    files: {
      "../escape.mjs": Buffer.from("x").toString("base64"),
      "manifest.json": pkg.files["manifest.json"],
    },
    digests: { "../escape.mjs": sha256("x"), "manifest.json": pkg.digests["manifest.json"] },
  };
  expect(
    verifyPrivatePluginPackage(JSON.stringify(traversalPkg), COMPANY_A, trust, { now }),
  ).toEqual({ ok: false, answer: "private_package_invalid" });

  const collidingPkg = {
    ...pkg,
    inventory: ["Manifest.json", "manifest.json"],
    files: {
      "Manifest.json": pkg.files["manifest.json"],
      "manifest.json": pkg.files["manifest.json"],
    },
    digests: {
      "Manifest.json": pkg.digests["manifest.json"],
      "manifest.json": pkg.digests["manifest.json"],
    },
  };
  expect(
    verifyPrivatePluginPackage(JSON.stringify(collidingPkg), COMPANY_A, trust, { now }),
  ).toEqual({ ok: false, answer: "private_package_invalid" });
});

it("stores content-addressed artefacts outside the checkout and detects tampering", async () => {
  const root = repositoryRoot();
  const insideCheckout = join(root, "packages");
  await expect(assertExternalArtefactStore(insideCheckout, root)).rejects.toThrow(
    "Artefact store must be outside the repository checkout",
  );

  // A directory inside the checkout whose name starts with ".." is still inside the checkout.
  const fakeCheckout = await mkdtemp(join(tmpdir(), "weft-checkout-"));
  const dotdotStore = join(fakeCheckout, "..store");
  await mkdir(dotdotStore);
  try {
    await expect(assertExternalArtefactStore(dotdotStore, fakeCheckout)).rejects.toThrow(
      "Artefact store must be outside the repository checkout",
    );
  } finally {
    await rm(fakeCheckout, { recursive: true, force: true });
  }

  // Invalid digest passed to artefactPath is refused.
  expect(() => artefactPath(workdir, "../escape")).toThrow(ArtefactMismatch);
  expect(() => artefactPath(workdir, "not-hex")).toThrow(ArtefactMismatch);

  const linkStore = join(workdir, "store-link");
  await symlink(workdir, linkStore);
  await expect(assertExternalArtefactStore(linkStore, root)).rejects.toThrow(
    "Artefact store must be a directory",
  );

  const store = await mkdtemp(join(tmpdir(), "weft-external-store-"));
  try {
    const bytes = Buffer.from(SAMPLE_CODE, "utf8");
    const digest = sha256(bytes);
    const written = await writeArtefact(store, digest, bytes, root);
    expect(await readFile(written, "utf8")).toBe(SAMPLE_CODE);
    expect((await verifyStoredArtefact(store, digest, root)).toString("utf8")).toBe(SAMPLE_CODE);

    // Tamper the stored artefact on disk: verifyStoredArtefact must refuse it.
    await chmod(written, 0o644);
    await writeFile(written, SAMPLE_CODE.replace("true", "false"));
    await expect(verifyStoredArtefact(store, digest, root)).rejects.toThrow(ArtefactMismatch);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

it("recomputes manifest and package digests from stored manifest_text and digests", () => {
  const trust = trustConfig();
  const pkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: { "manifest.json": SAMPLE_MANIFEST, "plugin.mjs": SAMPLE_CODE },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
  });
  const verified = verifyPrivatePluginPackage(JSON.stringify(pkg), COMPANY_A, trust);
  expect(verified.ok).toBe(true);
  if (!verified.ok) return;
  const stored = JSON.parse(JSON.stringify(verified.manifest));
  const parsed = JSON.parse(SAMPLE_MANIFEST);

  expect(
    verifyStoredManifestBinding({
      storedManifest: stored,
      verifiedManifest: stored,
      manifestText: SAMPLE_MANIFEST,
      digests: pkg.digests,
      packageDigest: pkg.packageDigest,
      codeDigest: sha256(SAMPLE_CODE),
    }),
  ).toBe(true);

  // Tampered manifest_text no longer hashes to digests["manifest.json"].
  const expanded = JSON.stringify({
    ...parsed,
    data: {
      ...parsed.data,
      grants: [{ resource: "core.contact", op: "read", fields: ["name", "phone"] }],
    },
  });
  expect(
    verifyStoredManifestBinding({
      storedManifest: JSON.parse(expanded),
      verifiedManifest: JSON.parse(expanded),
      manifestText: expanded,
      digests: pkg.digests,
      packageDigest: pkg.packageDigest,
      codeDigest: sha256(SAMPLE_CODE),
    }),
  ).toBe(false);

  // Recomputed digests with expanded manifest no longer hash to signed packageDigest.
  const forgedDigests = { ...pkg.digests, "manifest.json": sha256(expanded) };
  expect(
    verifyStoredManifestBinding({
      storedManifest: JSON.parse(expanded),
      verifiedManifest: JSON.parse(expanded),
      manifestText: expanded,
      digests: forgedDigests,
      packageDigest: pkg.packageDigest,
      codeDigest: sha256(SAMPLE_CODE),
    }),
  ).toBe(false);

  // Mismatched code_digest is refused.
  expect(
    verifyStoredManifestBinding({
      storedManifest: parsed,
      verifiedManifest: parsed,
      manifestText: SAMPLE_MANIFEST,
      digests: pkg.digests,
      packageDigest: pkg.packageDigest,
      codeDigest: "f".repeat(64),
    }),
  ).toBe(false);
});

it("signs, imports and reads back a card whose scene has a list of objects", () => {
  const closed = { type: "object", additionalProperties: false, properties: {} };
  const width = { type: "integer", minimum: 0, maximum: 500 };
  const model = { type: "string", maxLength: 10, enum: ["oak", "pine"] };
  const sample = JSON.parse(SAMPLE_MANIFEST);
  const manifestText = JSON.stringify({
    ...sample,
    data: {
      ...sample.data,
      grants: [{ resource: "bottega.shelf", op: "read", fields: ["value"] }],
    },
    actions: [
      {
        id: "bottega.estimate",
        version: 1,
        risk: "read",
        effects: ["records.read"],
        interactive: { inputSchema: closed, outputSchema: closed },
      },
    ],
    screens: [
      {
        id: "guide",
        title: { en: "Guide", it: "Guida" },
        script: "./screens/guide.js",
        style: "./screens/guide.css",
        operations: ["bottega.estimate@1"],
        scene: {
          ...closed,
          properties: {
            shelves: {
              type: "array",
              maxItems: 6,
              items: { ...closed, properties: { model, width } },
            },
          },
        },
      },
    ],
  });
  const pkg = createPrivatePluginPackage({
    companyId: COMPANY_A,
    files: {
      "manifest.json": manifestText,
      "plugin.mjs": SAMPLE_CODE,
      "screens/guide.js": "weft.show(null);",
      "screens/guide.css": "p { margin: 0; }",
    },
    publisherPrivateKey: publisherKeyPair.privateKey,
    reviewerPrivateKey: reviewerKeyPair.privateKey,
  });
  const raw = JSON.stringify(pkg);
  expect(inspectPrivatePluginPackage(raw, COMPANY_A, trustConfig(), "en")).toMatchObject({
    ok: true,
    preview: { permissions: expect.stringContaining('"shelves[].model"') },
  });
  const verified = verifyPrivatePluginPackage(raw, COMPANY_A, trustConfig());
  expect(verified).toMatchObject({ ok: true });
  if (!verified.ok) return;
  const stored = JSON.parse(JSON.stringify(verified.manifest));
  expect(
    verifyStoredManifestBinding({
      storedManifest: stored,
      verifiedManifest: stored,
      manifestText,
      digests: pkg.digests,
      packageDigest: pkg.packageDigest,
      codeDigest: sha256(SAMPLE_CODE),
    }),
  ).toBe(true);
});

it("accepts the file of the export only as the card names it, under both signatures", () => {
  const trust = trustConfig();
  const now = new Date("2026-12-20T12:00:00.000Z");
  const type = "shelf.fitting";
  const said = (en: string) => ({ en, it: en });
  const text = JSON.stringify({
    version: 1,
    words: { width: said("Width of the shelf") },
    records: [
      {
        resource: type,
        title: said("Fitting"),
        fields: [{ path: "width", name: "width" }],
        kept: said("The guarantee."),
      },
    ],
  });
  const { data, ...rest } = JSON.parse(SAMPLE_MANIFEST);
  const manifest = (digest: string | null) =>
    JSON.stringify({
      ...rest,
      data: {
        ...data,
        adds: { ...data.adds, recordTypes: [...(data.adds?.recordTypes ?? []), type] },
        ...(digest && { personExportFile: { file: "./person-export.json", digest } }),
      },
    });
  const pack = (files: Record<string, string>) =>
    createPrivatePluginPackage({
      companyId: COMPANY_A,
      files,
      publisherPrivateKey: publisherKeyPair.privateKey,
      reviewerPrivateKey: reviewerKeyPair.privateKey,
      issuedAt: now,
    });
  const verify = (pkg: object) =>
    verifyPrivatePluginPackage(JSON.stringify(pkg), COMPANY_A, trust, { now });
  const named = manifest(sha256(text));
  const good = pack({ "manifest.json": named, "person-export.json": text });
  const verified = verify(good);
  if (!verified.ok) throw Error(JSON.stringify(verified));
  expect(verified.personExport).toBe(text);
  expect(verified.manifest.data.personExport).toBeUndefined();
  expect(verified.described.data.personExport?.records[0]?.fields[0]?.name.en).toBe(
    "Width of the shelf",
  );
  const seen = inspectPrivatePluginPackage(JSON.stringify(good), COMPANY_A, trust, "en", { now });
  expect(seen.ok && seen.preview.permissions).toContain("Width of the shelf");
  // Without the file nothing changes.
  expect(verify(pack({ "manifest.json": manifest(null) }))).toMatchObject({
    ok: true,
    personExport: null,
  });

  const invalid = { ok: false, answer: "private_package_invalid" };
  const mismatch = { ok: false, answer: "private_digest_mismatch" };
  expect(verify(pack({ "manifest.json": named })), "missing").toEqual(invalid);
  for (const path of ["person-export.json", "docs/person-export.json", "Person-Export.json"])
    expect(verify(pack({ "manifest.json": manifest(null), [path]: text })), path).toEqual(invalid);
  expect(
    verify(
      pack({ "manifest.json": named, "person-export.json": text, "a/person-export.json": text }),
    ),
    "a second one",
  ).toEqual(invalid);
  const other = `${text} `;
  expect(
    verify(pack({ "manifest.json": named, "person-export.json": other })),
    "another digest",
  ).toEqual(mismatch);
  const changed = {
    ...good,
    files: { ...good.files, "person-export.json": Buffer.from(other).toString("base64") },
  };
  expect(verify(changed), "changed after the signatures").toEqual(mismatch);
  // The digests agree, but the publisher did not sign them.
  const digests = { ...good.digests, "person-export.json": sha256(other) };
  expect(
    verify({ ...changed, digests, packageDigest: computePackageDigest(digests) }).ok,
    "digests made again",
  ).toBe(false);
  const wrong = JSON.stringify({ version: 1, records: [], more: 1 });
  expect(
    verify(pack({ "manifest.json": manifest(sha256(wrong)), "person-export.json": wrong })),
  ).toMatchObject({ ok: false, answer: "manifest" });
});
