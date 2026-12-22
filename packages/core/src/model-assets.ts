// SPDX-License-Identifier: AGPL-3.0-only
// Strict 3D model format validation, bounds and geometry parsing for the core
// declarative 3D model viewer (slice S109). No external dependencies, no
// remote URI fetches, no plugin scripts or stylesheets.

export const MODEL_FORMATS = Object.freeze(["glb", "obj", "ply", "stl"] as const);
export type ModelFormat = (typeof MODEL_FORMATS)[number];

/** Byte and geometry bounds enforced before anything reaches the browser. */
export const MODEL_LIMITS = Object.freeze({
  maxBytes: 8_388_608,
  maxVertices: 100_000,
  maxTriangles: 100_000,
  maxPoints: 100_000,
});

export type ModelProblem = "format" | "too_big" | "empty" | "malformed" | "limits" | "unsafe";

/** The 3D model bytes cannot be displayed safely. The message carries no payload bytes. */
export class ModelInputError extends Error {
  readonly problem: ModelProblem;

  constructor(problem: ModelProblem) {
    super(`model_${problem}`);
    this.name = "ModelInputError";
    this.problem = problem;
  }
}

export interface ParsedModel {
  readonly format: ModelFormat;
  /** Flat [x, y, z, ...] normalized coordinates centered at origin within [-1, 1]. */
  readonly vertices: readonly number[];
  /** Flat [i0, i1, i2, ...] 0-based triangle indices (empty for point clouds). */
  readonly triangles: readonly number[];
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly isPointCloud: boolean;
  readonly bounds: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
}

export function isModelFormat(value: unknown): value is ModelFormat {
  return typeof value === "string" && (MODEL_FORMATS as readonly string[]).includes(value);
}

const UNSAFE_MARKUP = /^\s*(?:<!doctype|<html\b|<svg\b|<script\b|<\?xml\b)/i;

function rejectUnsafeMarkup(bytes: Uint8Array): void {
  const sample = new TextDecoder("utf-8", { fatal: false }).decode(
    bytes.subarray(0, Math.min(bytes.byteLength, 256)),
  );
  if (UNSAFE_MARKUP.test(sample)) throw new ModelInputError("unsafe");
}

function assertFinite(value: number): number {
  if (!Number.isFinite(value)) throw new ModelInputError("malformed");
  return value;
}

function finalizeGeometry(
  format: ModelFormat,
  rawVertices: number[],
  triangles: number[],
): ParsedModel {
  const vertexCount = rawVertices.length / 3;
  const triangleCount = triangles.length / 3;
  if (!Number.isInteger(vertexCount) || vertexCount < 1) {
    throw new ModelInputError("malformed");
  }
  const isPointCloud = triangleCount === 0;
  if (vertexCount > MODEL_LIMITS.maxVertices) throw new ModelInputError("limits");
  if (isPointCloud && vertexCount > MODEL_LIMITS.maxPoints) throw new ModelInputError("limits");
  if (triangleCount > MODEL_LIMITS.maxTriangles) throw new ModelInputError("limits");

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < rawVertices.length; i += 3) {
    const x = assertFinite(rawVertices[i] as number);
    const y = assertFinite(rawVertices[i + 1] as number);
    const z = assertFinite(rawVertices[i + 2] as number);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  for (let i = 0; i < triangles.length; i += 1) {
    const idx = triangles[i] as number;
    if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) {
      throw new ModelInputError("malformed");
    }
  }

  // Reserve enough range for differences between any two input coordinates.
  if (
    [minX, minY, minZ, maxX, maxY, maxZ].some((value) => Math.abs(value) > Number.MAX_VALUE / 2)
  ) {
    throw new ModelInputError("malformed");
  }
  const center = [
    assertFinite(minX / 2 + maxX / 2),
    assertFinite(minY / 2 + maxY / 2),
    assertFinite(minZ / 2 + maxZ / 2),
  ];
  const radius = assertFinite(
    Math.max(maxX / 2 - minX / 2, maxY / 2 - minY / 2, maxZ / 2 - minZ / 2),
  );
  if (radius === 0 && (minX !== maxX || minY !== maxY || minZ !== maxZ))
    throw new ModelInputError("malformed");
  const scale = assertFinite(radius > 0 ? 1 / radius : 1);
  const vertices = rawVertices.map((value, i) => {
    const normalized = assertFinite(
      Math.round((value - (center[i % 3] as number)) * scale * 10000) / 10000,
    );
    if (Math.abs(normalized) > 1) throw new ModelInputError("malformed");
    return normalized;
  });

  return {
    format,
    vertices,
    triangles,
    vertexCount,
    triangleCount,
    isPointCloud,
    bounds: {
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    },
  };
}

function parseObj(bytes: Uint8Array): ParsedModel {
  rejectUnsafeMarkup(bytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ModelInputError("malformed");
  }
  const vertices: number[] = [];
  const triangles: number[] = [];
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("v ") || line.startsWith("v\t")) {
      const parts = line.split(/\s+/);
      if (parts.length < 4) throw new ModelInputError("malformed");
      if (vertices.length / 3 >= MODEL_LIMITS.maxVertices) throw new ModelInputError("limits");
      vertices.push(
        assertFinite(Number(parts[1])),
        assertFinite(Number(parts[2])),
        assertFinite(Number(parts[3])),
      );
      continue;
    }
    if (line.startsWith("f ") || line.startsWith("f\t")) {
      const parts = line.split(/\s+/).slice(1);
      if (parts.length < 3) throw new ModelInputError("malformed");
      const count = vertices.length / 3;
      const face: number[] = [];
      for (const token of parts) {
        const rawIndex = token.split("/")[0] ?? "";
        if (!/^-?\d+$/.test(rawIndex)) throw new ModelInputError("malformed");
        const parsed = Number(rawIndex);
        const index = parsed > 0 ? parsed - 1 : count + parsed;
        if (!Number.isInteger(index) || index < 0 || index >= count) {
          throw new ModelInputError("malformed");
        }
        face.push(index);
      }
      for (let i = 1; i + 1 < face.length; i += 1) {
        if (triangles.length / 3 >= MODEL_LIMITS.maxTriangles) throw new ModelInputError("limits");
        triangles.push(face[0] as number, face[i] as number, face[i + 1] as number);
      }
    }
  }
  return finalizeGeometry("obj", vertices, triangles);
}

function parseAsciiStl(text: string): ParsedModel {
  const vertices: number[] = [];
  const triangles: number[] = [];
  const lines = text.split(/\r?\n/);
  let currentFace: number[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "") continue;
    if (line.startsWith("vertex ") || line.startsWith("vertex\t")) {
      const parts = line.split(/\s+/);
      if (parts.length !== 4) throw new ModelInputError("malformed");
      if (vertices.length / 3 >= MODEL_LIMITS.maxVertices) throw new ModelInputError("limits");
      const index = vertices.length / 3;
      vertices.push(
        assertFinite(Number(parts[1])),
        assertFinite(Number(parts[2])),
        assertFinite(Number(parts[3])),
      );
      currentFace.push(index);
      if (currentFace.length === 3) {
        if (triangles.length / 3 >= MODEL_LIMITS.maxTriangles) throw new ModelInputError("limits");
        triangles.push(
          currentFace[0] as number,
          currentFace[1] as number,
          currentFace[2] as number,
        );
        currentFace = [];
      }
    }
  }
  if (currentFace.length !== 0 || triangles.length === 0) throw new ModelInputError("malformed");
  return finalizeGeometry("stl", vertices, triangles);
}

function parseStl(bytes: Uint8Array): ParsedModel {
  rejectUnsafeMarkup(bytes);
  // Binary STL: 80-byte header + 4-byte uint32 count + 50 bytes per triangle.
  if (bytes.byteLength >= 84) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const triCount = view.getUint32(80, true);
    if (triCount > MODEL_LIMITS.maxTriangles) {
      if (84 + triCount * 50 === bytes.byteLength) throw new ModelInputError("limits");
    } else if (triCount >= 1 && 84 + triCount * 50 === bytes.byteLength) {
      if (triCount * 3 > MODEL_LIMITS.maxVertices) throw new ModelInputError("limits");
      const vertices: number[] = [];
      const triangles: number[] = [];
      let offset = 84;
      for (let i = 0; i < triCount; i += 1) {
        offset += 12; // skip facet normal
        const base = i * 3;
        for (let v = 0; v < 3; v += 1) {
          const x = assertFinite(view.getFloat32(offset, true));
          const y = assertFinite(view.getFloat32(offset + 4, true));
          const z = assertFinite(view.getFloat32(offset + 8, true));
          offset += 12;
          vertices.push(x, y, z);
        }
        offset += 2; // skip attribute byte count
        triangles.push(base, base + 1, base + 2);
      }
      return finalizeGeometry("stl", vertices, triangles);
    }
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ModelInputError("malformed");
  }
  if (!/^\s*solid\b/i.test(text)) throw new ModelInputError("malformed");
  return parseAsciiStl(text);
}

function parsePly(bytes: Uint8Array): ParsedModel {
  rejectUnsafeMarkup(bytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ModelInputError("malformed");
  }
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "ply") throw new ModelInputError("malformed");

  let isAscii = false;
  let vertexCount = 0;
  let faceCount = 0;
  let currentElement: "vertex" | "face" | "other" | null = null;
  const vertexProps: string[] = [];
  let headerEnd = -1;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? "";
    if (line === "" || line.startsWith("comment ")) continue;
    if (line === "end_header") {
      headerEnd = i;
      break;
    }
    const parts = line.split(/\s+/);
    if (parts[0] === "format") {
      if (parts[1] !== "ascii") throw new ModelInputError("format");
      isAscii = true;
    } else if (parts[0] === "element") {
      const count = Number(parts[2]);
      if (!Number.isInteger(count) || count < 0) throw new ModelInputError("malformed");
      if (parts[1] === "vertex") {
        currentElement = "vertex";
        vertexCount = count;
      } else if (parts[1] === "face") {
        currentElement = "face";
        faceCount = count;
      } else {
        currentElement = "other";
      }
    } else if (parts[0] === "property" && currentElement === "vertex") {
      const propName = parts[parts.length - 1];
      if (propName) vertexProps.push(propName);
    }
  }

  if (!isAscii || headerEnd < 0 || vertexCount < 1) throw new ModelInputError("malformed");
  if (vertexCount > MODEL_LIMITS.maxVertices || faceCount > MODEL_LIMITS.maxTriangles) {
    throw new ModelInputError("limits");
  }
  const xi = vertexProps.indexOf("x");
  const yi = vertexProps.indexOf("y");
  const zi = vertexProps.indexOf("z");
  if (xi < 0 || yi < 0 || zi < 0) throw new ModelInputError("malformed");

  const vertices: number[] = [];
  const triangles: number[] = [];
  let cursor = headerEnd + 1;

  for (let v = 0; v < vertexCount; v += 1) {
    while (cursor < lines.length && (lines[cursor]?.trim() ?? "") === "") cursor += 1;
    const parts = (lines[cursor]?.trim() ?? "").split(/\s+/);
    cursor += 1;
    if (parts.length < vertexProps.length) throw new ModelInputError("malformed");
    vertices.push(
      assertFinite(Number(parts[xi])),
      assertFinite(Number(parts[yi])),
      assertFinite(Number(parts[zi])),
    );
  }

  for (let f = 0; f < faceCount; f += 1) {
    while (cursor < lines.length && (lines[cursor]?.trim() ?? "") === "") cursor += 1;
    const parts = (lines[cursor]?.trim() ?? "").split(/\s+/);
    cursor += 1;
    const n = Number(parts[0]);
    if (!Number.isInteger(n) || n < 3 || parts.length < n + 1) {
      throw new ModelInputError("malformed");
    }
    const indices: number[] = [];
    for (let k = 0; k < n; k += 1) {
      const idx = Number(parts[k + 1]);
      if (!Number.isInteger(idx) || idx < 0 || idx >= vertexCount) {
        throw new ModelInputError("malformed");
      }
      indices.push(idx);
    }
    for (let k = 1; k + 1 < indices.length; k += 1) {
      if (triangles.length / 3 >= MODEL_LIMITS.maxTriangles) throw new ModelInputError("limits");
      triangles.push(indices[0] as number, indices[k] as number, indices[k + 1] as number);
    }
  }

  return finalizeGeometry("ply", vertices, triangles);
}

interface GlbBuffer {
  readonly byteLength?: number;
  readonly uri?: unknown;
}
interface GlbBufferView {
  readonly buffer?: number;
  readonly byteOffset?: number;
  readonly byteLength?: number;
  readonly byteStride?: number;
}
interface GlbAccessor {
  readonly bufferView?: number;
  readonly byteOffset?: number;
  readonly componentType?: number;
  readonly count?: number;
  readonly type?: string;
}
interface GlbPrimitive {
  readonly attributes?: Readonly<Record<string, number>>;
  readonly indices?: number;
  readonly mode?: number;
}
interface GlbMesh {
  readonly primitives?: readonly GlbPrimitive[];
}
interface GlbDocument {
  readonly asset?: { readonly version?: string };
  readonly extensionsRequired?: readonly unknown[];
  readonly buffers?: readonly GlbBuffer[];
  readonly images?: readonly { readonly uri?: unknown }[];
  readonly bufferViews?: readonly GlbBufferView[];
  readonly accessors?: readonly GlbAccessor[];
  readonly meshes?: readonly GlbMesh[];
}

function parseGlb(bytes: Uint8Array): ParsedModel {
  if (bytes.byteLength < 20) throw new ModelInputError("malformed");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  const version = view.getUint32(4, true);
  const totalLength = view.getUint32(8, true);
  // Magic "glTF" = 0x46546C67, version 2.
  if (magic !== 0x46546c67 || version !== 2 || totalLength !== bytes.byteLength) {
    throw new ModelInputError("malformed");
  }

  let offset = 12;
  let jsonBytes: Uint8Array | undefined;
  let binBytes: Uint8Array | undefined;
  while (offset + 8 <= bytes.byteLength) {
    const chunkLength = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLength > bytes.byteLength) throw new ModelInputError("malformed");
    const slice = bytes.subarray(offset, offset + chunkLength);
    if (chunkType === 0x4e4f534a && jsonBytes === undefined) {
      jsonBytes = slice;
    } else if (chunkType === 0x004e4942 && binBytes === undefined) {
      binBytes = slice;
    }
    offset += chunkLength;
  }
  if (!jsonBytes) throw new ModelInputError("malformed");

  let doc: GlbDocument;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(jsonBytes);
    doc = JSON.parse(text) as GlbDocument;
  } catch {
    throw new ModelInputError("malformed");
  }
  if (typeof doc !== "object" || doc === null || doc.asset?.version !== "2.0") {
    throw new ModelInputError("malformed");
  }
  if (Array.isArray(doc.extensionsRequired) && doc.extensionsRequired.length > 0) {
    throw new ModelInputError("unsafe");
  }
  for (const buffer of doc.buffers ?? []) {
    if (buffer?.uri !== undefined) throw new ModelInputError("unsafe");
  }
  for (const image of doc.images ?? []) {
    if (image?.uri !== undefined) throw new ModelInputError("unsafe");
  }
  if (!binBytes || !Array.isArray(doc.meshes) || doc.meshes.length === 0) {
    throw new ModelInputError("malformed");
  }

  const binView = new DataView(binBytes.buffer, binBytes.byteOffset, binBytes.byteLength);
  const bufferViews = doc.bufferViews ?? [];
  const accessors = doc.accessors ?? [];

  const vertices: number[] = [];
  const triangles: number[] = [];

  for (const mesh of doc.meshes) {
    for (const primitive of mesh.primitives ?? []) {
      const mode = primitive.mode ?? 4;
      if (mode !== 4 && mode !== 0) throw new ModelInputError("format");
      const posIdx = primitive.attributes?.POSITION;
      if (typeof posIdx !== "number") throw new ModelInputError("malformed");
      const posAcc = accessors[posIdx];
      if (
        posAcc?.type !== "VEC3" ||
        posAcc.componentType !== 5126 ||
        typeof posAcc.count !== "number" ||
        posAcc.count < 1 ||
        typeof posAcc.bufferView !== "number"
      ) {
        throw new ModelInputError("malformed");
      }
      const posView = bufferViews[posAcc.bufferView];
      if (posView?.buffer !== 0 || typeof posView.byteLength !== "number") {
        throw new ModelInputError("malformed");
      }
      const stride = posView.byteStride ?? 12;
      if (stride < 12) throw new ModelInputError("malformed");
      const posStart = (posView.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
      const posEnd = posStart + (posAcc.count - 1) * stride + 12;
      if (posStart < 0 || posEnd > binBytes.byteLength) throw new ModelInputError("malformed");

      const baseVertex = vertices.length / 3;
      if (baseVertex + posAcc.count > MODEL_LIMITS.maxVertices) {
        throw new ModelInputError("limits");
      }
      for (let i = 0; i < posAcc.count; i += 1) {
        const at = posStart + i * stride;
        vertices.push(
          assertFinite(binView.getFloat32(at, true)),
          assertFinite(binView.getFloat32(at + 4, true)),
          assertFinite(binView.getFloat32(at + 8, true)),
        );
      }

      if (mode === 0) continue; // POINTS

      if (typeof primitive.indices === "number") {
        const idxAcc = accessors[primitive.indices];
        if (
          idxAcc?.type !== "SCALAR" ||
          typeof idxAcc.count !== "number" ||
          idxAcc.count < 3 ||
          idxAcc.count % 3 !== 0 ||
          typeof idxAcc.bufferView !== "number"
        ) {
          throw new ModelInputError("malformed");
        }
        const idxView = bufferViews[idxAcc.bufferView];
        if (idxView?.buffer !== 0) throw new ModelInputError("malformed");
        const compSize =
          idxAcc.componentType === 5121
            ? 1
            : idxAcc.componentType === 5123
              ? 2
              : idxAcc.componentType === 5125
                ? 4
                : 0;
        if (compSize === 0) throw new ModelInputError("malformed");
        const idxStart = (idxView.byteOffset ?? 0) + (idxAcc.byteOffset ?? 0);
        if (idxStart < 0 || idxStart + idxAcc.count * compSize > binBytes.byteLength) {
          throw new ModelInputError("malformed");
        }
        if (triangles.length / 3 + idxAcc.count / 3 > MODEL_LIMITS.maxTriangles) {
          throw new ModelInputError("limits");
        }
        for (let i = 0; i < idxAcc.count; i += 1) {
          const at = idxStart + i * compSize;
          const local =
            compSize === 1
              ? binView.getUint8(at)
              : compSize === 2
                ? binView.getUint16(at, true)
                : binView.getUint32(at, true);
          if (local >= posAcc.count) throw new ModelInputError("malformed");
          triangles.push(baseVertex + local);
        }
      } else {
        if (posAcc.count < 3 || posAcc.count % 3 !== 0) throw new ModelInputError("malformed");
        if (triangles.length / 3 + posAcc.count / 3 > MODEL_LIMITS.maxTriangles) {
          throw new ModelInputError("limits");
        }
        for (let i = 0; i < posAcc.count; i += 1) {
          triangles.push(baseVertex + i);
        }
      }
    }
  }

  return finalizeGeometry("glb", vertices, triangles);
}

/**
 * Validates and parses raw 3D model bytes against the declared format and
 * hard limits. Rejects empty, oversized, malformed, over-limit or unsafe inputs.
 */
export function parseModelBytes(bytes: Uint8Array, format: ModelFormat): ParsedModel {
  if (!isModelFormat(format)) throw new ModelInputError("format");
  if (bytes.byteLength < 1) throw new ModelInputError("empty");
  if (bytes.byteLength > MODEL_LIMITS.maxBytes) throw new ModelInputError("too_big");

  switch (format) {
    case "obj":
      return parseObj(bytes);
    case "stl":
      return parseStl(bytes);
    case "ply":
      return parsePly(bytes);
    case "glb":
      return parseGlb(bytes);
  }
}
