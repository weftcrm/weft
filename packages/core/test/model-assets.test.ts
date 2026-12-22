// SPDX-License-Identifier: AGPL-3.0-only
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { receive } from "../src/connectors/responses.ts";
import {
  MODEL_FORMATS,
  MODEL_LIMITS,
  ModelInputError,
  parseModelBytes,
} from "../src/model-assets.ts";

function buildGlb(doc: object, bin: Uint8Array): Uint8Array {
  const jsonRaw = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonRaw.byteLength + jsonPad);
  jsonChunk.set(jsonRaw);
  jsonChunk.fill(0x20, jsonRaw.byteLength);

  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binChunk = new Uint8Array(bin.byteLength + binPad);
  binChunk.set(bin);

  const totalLength = 12 + 8 + jsonChunk.byteLength + 8 + binChunk.byteLength;
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); // "glTF"
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLength, true);

  let offset = 12;
  view.setUint32(offset, jsonChunk.byteLength, true);
  view.setUint32(offset + 4, 0x4e4f534a, true); // "JSON"
  offset += 8;
  out.set(jsonChunk, offset);
  offset += jsonChunk.byteLength;

  view.setUint32(offset, binChunk.byteLength, true);
  view.setUint32(offset + 4, 0x004e4942, true); // "BIN\0"
  offset += 8;
  out.set(binChunk, offset);
  return out;
}

function buildBinaryStl(triangles: number[][][]): Uint8Array {
  const out = new Uint8Array(84 + triangles.length * 50);
  const view = new DataView(out.buffer);
  view.setUint32(80, triangles.length, true);
  let offset = 84;
  for (const tri of triangles) {
    offset += 12; // normal
    for (const vertex of tri) {
      view.setFloat32(offset, vertex[0] ?? 0, true);
      view.setFloat32(offset + 4, vertex[1] ?? 0, true);
      view.setFloat32(offset + 8, vertex[2] ?? 0, true);
      offset += 12;
    }
    offset += 2; // attribute byte count
  }
  return out;
}

function triangleGlb() {
  const floats = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const indices = new Uint16Array([0, 1, 2]);
  const bin = new Uint8Array(floats.byteLength + indices.byteLength);
  bin.set(new Uint8Array(floats.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), floats.byteLength);
  const doc = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: floats.byteLength },
      { buffer: 0, byteOffset: floats.byteLength, byteLength: indices.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  };
  const glb = buildGlb(doc, bin);

  return { floats, bin, doc, glb };
}

it("matches each connector asset against all seven declarations and rejects ambiguous bytes", async () => {
  const obj = Buffer.from("v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
  const stl = Buffer.from(
    buildBinaryStl([
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
    ]),
  );
  const documents = [
    ["pdf", "application/pdf", Buffer.from("%PDF-1.7\n")],
    ["png", "image/png", Buffer.from("89504e470d0a1a0a", "hex")],
    ["jpeg", "image/jpeg", Buffer.from("ffd8ff", "hex")],
  ] as const;
  const formats = [
    ...documents,
    ["obj", "model/obj", obj],
    ["stl", "model/stl", stl],
    ["glb", "model/gltf-binary", Buffer.from(triangleGlb().glb)],
    [
      "ply",
      "model/ply",
      Buffer.from(
        "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nend_header\n0 0 0\n1 0 0\n0 1 0\n",
      ),
    ],
  ] as const;
  const read = (bytes: Buffer, extension: string, type: string, header = type) =>
    receive(
      Object.assign(Readable.from([bytes]), {
        statusCode: 200,
        complete: true,
        headers: { "content-type": header.toUpperCase() },
      }) as unknown as IncomingMessage,
      {
        kind: "asset",
        method: "POST",
        purpose: "archive",
        path: "/render",
        action: "render",
        extension,
        mediaTypes: [type],
        maxBytes: 4096,
      },
      AbortSignal.timeout(5000),
    );
  for (const [actual, expected, bytes] of formats) {
    for (const [extension, type] of formats) {
      const response = await read(bytes, extension, type);
      if (actual === extension)
        expect(response).toEqual({
          bytes,
          storageType: type.startsWith("model/") ? "application/octet-stream" : type,
        });
      else {
        expect(response, actual + " as " + extension).toBeUndefined();
        expect(await read(bytes, actual, expected, type)).toBeUndefined();
      }
    }
  }
  const ambiguous = [
    Buffer.concat([documents[0][2], obj]),
    ...documents.map(([, , signature]) => {
      const binary = Buffer.from(stl);
      signature.copy(binary);
      return binary;
    }),
  ];
  for (const bytes of ambiguous) {
    for (const [extension, type] of formats)
      expect(await read(bytes, extension, type)).toBeUndefined();
  }
});

describe("3D model formats and limits (S109)", () => {
  it("keeps formats and limits aligned between core and plugin-ui", () => {
    expect(MODEL_FORMATS).toEqual(["glb", "obj", "ply", "stl"]);
    expect(MODEL_LIMITS).toEqual({
      maxBytes: 8_388_608,
      maxVertices: 100_000,
      maxTriangles: 100_000,
      maxPoints: 100_000,
    });
  });

  it("parses OBJ, ASCII/binary STL, ASCII PLY and GLB 2.0 meshes and point clouds", () => {
    const obj = new TextEncoder().encode(
      "# tetrahedron\nv 0 0 0\nv 2 0 0\nv 0 2 0\nv 0 0 2\nf 1 2 3\nf 1 2 4\nf 2 3 4\nf 1 3 4\n",
    );
    const parsedObj = parseModelBytes(obj, "obj");
    expect(parsedObj.format).toBe("obj");
    expect(parsedObj.vertexCount).toBe(4);
    expect(parsedObj.triangleCount).toBe(4);
    expect(parsedObj.isPointCloud).toBe(false);
    expect(parsedObj.bounds).toEqual({ min: [0, 0, 0], max: [2, 2, 2] });

    const objCloud = new TextEncoder().encode("v 0 0 0\nv 1 2 3\nv -1 0 1\n");
    const parsedCloud = parseModelBytes(objCloud, "obj");
    expect(parsedCloud.vertexCount).toBe(3);
    expect(parsedCloud.triangleCount).toBe(0);
    expect(parsedCloud.isPointCloud).toBe(true);

    const asciiStl = new TextEncoder().encode(
      "solid tri\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid tri\n",
    );
    const parsedAsciiStl = parseModelBytes(asciiStl, "stl");
    expect(parsedAsciiStl.format).toBe("stl");
    expect(parsedAsciiStl.triangleCount).toBe(1);
    expect(parsedAsciiStl.vertexCount).toBe(3);

    const binStl = buildBinaryStl([
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
    ]);
    const parsedBinStl = parseModelBytes(binStl, "stl");
    expect(parsedBinStl.format).toBe("stl");
    expect(parsedBinStl.triangleCount).toBe(1);

    const ply = new TextEncoder().encode(
      "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n",
    );
    const parsedPly = parseModelBytes(ply, "ply");
    expect(parsedPly.format).toBe("ply");
    expect(parsedPly.vertexCount).toBe(3);
    expect(parsedPly.triangleCount).toBe(1);

    const { floats, bin, doc, glb } = triangleGlb();
    const parsedGlb = parseModelBytes(glb, "glb");
    expect(parsedGlb.format).toBe("glb");
    expect(parsedGlb.vertexCount).toBe(3);
    expect(parsedGlb.triangleCount).toBe(1);
    for (const extra of [
      { images: [{ uri: "https://example.test/a.png" }] },
      { extensionsRequired: ["EXT_example"] },
    ]) {
      expect(() => parseModelBytes(buildGlb({ ...doc, ...extra }, bin), "glb")).toThrowError(
        new ModelInputError("unsafe"),
      );
    }
    const malformed = new ModelInputError("malformed");
    new DataView(glb.buffer).setUint32(12, glb.length + 1, true);
    expect(() => parseModelBytes(glb, "glb")).toThrowError(malformed);
    expect(() =>
      parseModelBytes(
        buildGlb(
          { ...doc, accessors: doc.accessors.map((a) => ({ ...a, byteOffset: bin.length })) },
          bin,
        ),
        "glb",
      ),
    ).toThrowError(malformed);
    bin[floats.byteLength] = 3;
    expect(() => parseModelBytes(buildGlb(doc, bin), "glb")).toThrowError(malformed);
  });

  it("rejects unrepresentable scales, invalid indices and inconsistent file headers", () => {
    const malformed = new ModelInputError("malformed");
    for (const obj of [
      "v 1e308 0 0\nv 1.7e308 0 0\nv 1.5e308 1 0\nf 1 2 3",
      "v 0 0 0\nv 1e-320 0 0",
      ...[0, -4, 4].map((index) => `v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 ${index}`),
    ])
      expect(() => parseModelBytes(Buffer.from(obj), "obj")).toThrowError(malformed);
    const ply =
      "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n";
    for (const invalid of [
      ply.replace("vertex 3", "vertex 9"),
      ply.replace("face 1", "face 8"),
      ply.replace("3 0 1 2", "3 0 1 3"),
    ]) {
      expect(() => parseModelBytes(Buffer.from(invalid), "ply")).toThrowError(malformed);
    }
    expect(() =>
      parseModelBytes(Buffer.from(ply.replace("ascii", "binary_little_endian")), "ply"),
    ).toThrowError(new ModelInputError("format"));
    const stl = buildBinaryStl([
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
    ]);
    new DataView(stl.buffer).setUint32(80, 2, true);
    expect(() => parseModelBytes(stl, "stl")).toThrowError(malformed);
  });

  it("refuses empty, oversized, over-limit, malformed and unsafe 3D inputs", () => {
    expect(() => parseModelBytes(new Uint8Array(0), "obj")).toThrowError(
      new ModelInputError("empty"),
    );
    expect(() => parseModelBytes(new Uint8Array(MODEL_LIMITS.maxBytes + 1), "obj")).toThrowError(
      new ModelInputError("too_big"),
    );
    expect(() => parseModelBytes(new TextEncoder().encode("v 0 0 0"), "fbx" as never)).toThrowError(
      new ModelInputError("format"),
    );

    for (const payload of [
      "<html><body>bad</body></html>",
      "<svg onload=alert(1)></svg>",
      "<script>alert(1)</script>",
      "<?xml version='1.0'?><root/>",
    ]) {
      expect(() => parseModelBytes(new TextEncoder().encode(payload), "obj")).toThrowError(
        new ModelInputError("unsafe"),
      );
    }

    // GLB with external URI is refused as unsafe.
    const unsafeGlb = buildGlb(
      {
        asset: { version: "2.0" },
        buffers: [{ byteLength: 12, uri: "https://example.com/model.bin" }],
      },
      new Uint8Array(12),
    );
    expect(() => parseModelBytes(unsafeGlb, "glb")).toThrowError(new ModelInputError("unsafe"));

    // Non-finite coordinate is refused as malformed.
    expect(() => parseModelBytes(new TextEncoder().encode("v NaN 0 0\n"), "obj")).toThrowError(
      new ModelInputError("malformed"),
    );

    // Exceeding vertex count limit is refused as limits.
    const overLimit = new TextEncoder().encode("v 0 0 0\n".repeat(MODEL_LIMITS.maxVertices + 1));
    expect(() => parseModelBytes(overLimit, "obj")).toThrowError(new ModelInputError("limits"));
  });
});
