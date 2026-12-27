// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// Core declarative 3D model viewer (slice S109).
// Draws validated 3D meshes and point clouds using Weft design tokens only,
// with pointer/touch/keyboard rotation, an accessible static SVG projection,
// and automatic clearing on bfcache restore so revoked private files never reopen.
import type { ModelFormat, ParsedModel } from "@weft/core";
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Locale } from "../i18n/locale";
import { translator } from "../i18n/translate";
import type { ModelChoice } from "../lib/model-assets";

export interface ModelViewerProps {
  readonly label: string;
  readonly description: string;
  readonly empty: string;
  readonly format: ModelFormat;
  readonly assetId?: string | undefined;
  readonly contactId?: string | undefined;
  readonly pluginId?: string | undefined;
  readonly locale: Locale;
  readonly initialModel?: ParsedModel | undefined;
}

type ViewerLoadState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly model: ParsedModel;
      readonly displayName?: string | undefined;
    }
  | { readonly kind: "unavailable" }
  | { readonly kind: "invalid" };

const DEFAULT_YAW = 30;
const DEFAULT_PITCH = -18;
const DEFAULT_ZOOM = 1;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const STEP_DEG = 15;
const SVG_MAX_PRIMITIVES = 1_600;

function normalizeAngle(deg: number): number {
  const mod = ((deg % 360) + 360) % 360;
  return mod > 180 ? mod - 360 : mod;
}

function clampPitch(deg: number): number {
  return Math.max(-85, Math.min(85, deg));
}

function clampZoom(value: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(value * 100) / 100));
}

function projectPoint(
  x: number,
  y: number,
  z: number,
  cosY: number,
  sinY: number,
  cosP: number,
  sinP: number,
  width: number,
  height: number,
  scale: number,
): [number, number, number] {
  const rx = x * cosY + z * sinY;
  const rz1 = -x * sinY + z * cosY;
  const ry = y * cosP - rz1 * sinP;
  const rz = y * sinP + rz1 * cosP;
  const perspective = 3.2 / (3.2 - rz * 0.45);
  const px = width / 2 + rx * scale * perspective;
  const py = height / 2 - ry * scale * perspective;
  return [px, py, rz];
}

function buildStaticSvgPrimitives(model: ParsedModel, yawDeg: number, pitchDeg: number) {
  const width = 320;
  const height = 220;
  const scale = Math.min(width, height) * 0.36;
  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);

  const projected: [number, number, number][] = [];
  for (let i = 0; i < model.vertices.length; i += 3) {
    projected.push(
      projectPoint(
        model.vertices[i] ?? 0,
        model.vertices[i + 1] ?? 0,
        model.vertices[i + 2] ?? 0,
        cosY,
        sinY,
        cosP,
        sinP,
        width,
        height,
        scale,
      ),
    );
  }

  if (model.isPointCloud || model.triangles.length === 0) {
    const step = Math.max(1, Math.ceil(projected.length / SVG_MAX_PRIMITIVES));
    const points: { cx: number; cy: number; opacity: number }[] = [];
    for (let i = 0; i < projected.length; i += step) {
      const p = projected[i];
      if (!p) continue;
      points.push({
        cx: Math.round(p[0] * 10) / 10,
        cy: Math.round(p[1] * 10) / 10,
        opacity: Math.max(0.35, Math.min(1, 0.7 + p[2] * 0.25)),
      });
    }
    return { kind: "points" as const, points };
  }

  const triCount = model.triangles.length / 3;
  const step = Math.max(1, Math.ceil(triCount / SVG_MAX_PRIMITIVES));
  const faces: { points: string; depth: number; opacity: number }[] = [];
  for (let i = 0; i < triCount; i += step) {
    const a = projected[model.triangles[i * 3] ?? 0];
    const b = projected[model.triangles[i * 3 + 1] ?? 0];
    const c = projected[model.triangles[i * 3 + 2] ?? 0];
    if (!a || !b || !c) continue;
    const depth = (a[2] + b[2] + c[2]) / 3;
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const area = Math.abs(ux * vy - uy * vx);
    if (area < 0.01) continue;
    const opacity = Math.max(0.25, Math.min(0.92, 0.55 + depth * 0.24));
    faces.push({
      points: `${Math.round(a[0] * 10) / 10},${Math.round(a[1] * 10) / 10} ${Math.round(b[0] * 10) / 10},${Math.round(b[1] * 10) / 10} ${Math.round(c[0] * 10) / 10},${Math.round(c[1] * 10) / 10}`,
      depth,
      opacity,
    });
  }
  faces.sort((left, right) => left.depth - right.depth);
  return { kind: "mesh" as const, faces };
}

export function ModelViewer({
  label,
  description,
  empty,
  format,
  assetId,
  pluginId,
  contactId,
  locale,
  initialModel,
}: ModelViewerProps) {
  const t = translator(locale);
  const headingId = useId();
  const descId = useId();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);

  const [state, setState] = useState<ViewerLoadState>(() =>
    initialModel
      ? { kind: "ready", model: initialModel }
      : assetId
        ? { kind: "loading" }
        : { kind: "unavailable" },
  );
  const [yaw, setYaw] = useState(DEFAULT_YAW);
  const [pitch, setPitch] = useState(DEFAULT_PITCH);
  const [zoom, setZoom] = useState(DEFAULT_ZOOM);
  const [staticMode, setStaticMode] = useState(false);

  // Respect prefers-reduced-motion by starting in accessible static mode.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setStaticMode(true);
    }
  }, []);

  const loadAsset = useCallback(
    (signal?: AbortSignal) => {
      if (initialModel) {
        setState({ kind: "ready", model: initialModel });
        return;
      }
      if (!assetId) {
        setState({ kind: "unavailable" });
        return;
      }
      setState({ kind: "loading" });
      void fetch("/files/model", {
        method: "POST",
        cache: "no-store",
        redirect: "error",
        headers: { "content-type": "application/json" },
        ...(signal !== undefined ? { signal } : {}),
        body: JSON.stringify({
          assetId,
          format,
          pluginId,
          contactId,
        }),
      })
        .then(async (response) => {
          if (signal?.aborted) return;
          if (response.status === 422) {
            setState({ kind: "invalid" });
            return;
          }
          if (!response.ok) {
            setState({ kind: "unavailable" });
            return;
          }
          const payload = (await response.json().catch(() => null)) as {
            status?: unknown;
            displayName?: unknown;
            model?: ParsedModel;
          } | null;
          if (payload?.status === "ok" && payload.model) {
            setState({
              kind: "ready",
              model: payload.model,
              displayName:
                typeof payload.displayName === "string" ? payload.displayName : undefined,
            });
          } else {
            setState({ kind: "unavailable" });
          }
        })
        .catch(() => {
          if (!signal?.aborted) setState({ kind: "unavailable" });
        });
    },
    [assetId, format, initialModel, pluginId, contactId],
  );

  // Clear loaded private geometry on pagehide and revalidate on bfcache restore
  // or tab visibility return so a revoked private file never reopens.
  useEffect(() => {
    if (initialModel) return;
    let controller = new AbortController();
    loadAsset(controller.signal);

    const onHide = () => {
      controller.abort();
      setState({ kind: "unavailable" });
    };
    const onShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        controller.abort();
        controller = new AbortController();
        loadAsset(controller.signal);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        controller.abort();
        controller = new AbortController();
        loadAsset(controller.signal);
      }
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [initialModel, loadAsset]);

  // Draw the 3D scene onto the 2D canvas whenever geometry or camera changes.
  useEffect(() => {
    if (staticMode || state.kind !== "ready") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const styles = getComputedStyle(canvas);
    const bg = styles.getPropertyValue("--bg-subtle").trim() || styles.backgroundColor;
    const stroke = styles.getPropertyValue("--line-strong").trim() || styles.borderColor;
    const accent = styles.getPropertyValue("--accent-default").trim() || styles.color;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);
    if (bg) {
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);
    }

    const model = state.model;
    const yawRad = (yaw * Math.PI) / 180;
    const pitchRad = (pitch * Math.PI) / 180;
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    const cosP = Math.cos(pitchRad);
    const sinP = Math.sin(pitchRad);
    const scale = Math.min(width, height) * 0.36 * zoom;

    const projected: [number, number, number][] = [];
    for (let i = 0; i < model.vertices.length; i += 3) {
      projected.push(
        projectPoint(
          model.vertices[i] ?? 0,
          model.vertices[i + 1] ?? 0,
          model.vertices[i + 2] ?? 0,
          cosY,
          sinY,
          cosP,
          sinP,
          width,
          height,
          scale,
        ),
      );
    }

    if (model.isPointCloud || model.triangles.length === 0) {
      ctx.fillStyle = accent;
      for (const p of projected) {
        ctx.globalAlpha = Math.max(0.25, Math.min(1, 0.65 + p[2] * 0.25));
        ctx.beginPath();
        ctx.arc(p[0], p[1], 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      return;
    }

    const triCount = model.triangles.length / 3;
    const faces: {
      a: [number, number, number];
      b: [number, number, number];
      c: [number, number, number];
      depth: number;
    }[] = [];
    for (let i = 0; i < triCount; i += 1) {
      const a = projected[model.triangles[i * 3] ?? 0];
      const b = projected[model.triangles[i * 3 + 1] ?? 0];
      const c = projected[model.triangles[i * 3 + 2] ?? 0];
      if (!a || !b || !c) continue;
      faces.push({ a, b, c, depth: (a[2] + b[2] + c[2]) / 3 });
    }
    faces.sort((left, right) => left.depth - right.depth);

    ctx.lineWidth = 1;
    ctx.strokeStyle = stroke || accent;
    ctx.fillStyle = accent;
    for (const face of faces) {
      ctx.beginPath();
      ctx.moveTo(face.a[0], face.a[1]);
      ctx.lineTo(face.b[0], face.b[1]);
      ctx.lineTo(face.c[0], face.c[1]);
      ctx.closePath();
      ctx.globalAlpha = Math.max(0.24, Math.min(0.88, 0.5 + face.depth * 0.24));
      ctx.fill();
      ctx.globalAlpha = 0.7;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }, [pitch, state, staticMode, yaw, zoom]);

  const staticSvg = useMemo(() => {
    if (state.kind !== "ready") return null;
    return buildStaticSvgPrimitives(state.model, yaw, pitch);
  }, [pitch, state, yaw]);

  function onPointerDown(event: PointerEvent<HTMLCanvasElement>) {
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event: PointerEvent<HTMLCanvasElement>) {
    const active = dragRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.x;
    const dy = event.clientY - active.y;
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    setYaw((prev) => normalizeAngle(Math.round(prev + dx * 0.8)));
    setPitch((prev) => clampPitch(Math.round(prev + dy * 0.8)));
  }

  function onPointerUp(event: PointerEvent<HTMLCanvasElement>) {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  }

  function onCanvasKeyDown(event: KeyboardEvent<HTMLCanvasElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        setYaw((prev) => normalizeAngle(prev - STEP_DEG));
        break;
      case "ArrowRight":
        event.preventDefault();
        setYaw((prev) => normalizeAngle(prev + STEP_DEG));
        break;
      case "ArrowUp":
        event.preventDefault();
        setPitch((prev) => clampPitch(prev - STEP_DEG));
        break;
      case "ArrowDown":
        event.preventDefault();
        setPitch((prev) => clampPitch(prev + STEP_DEG));
        break;
      case "+":
      case "=":
        event.preventDefault();
        setZoom((prev) => clampZoom(prev + 0.15));
        break;
      case "-":
      case "_":
        event.preventDefault();
        setZoom((prev) => clampZoom(prev - 0.15));
        break;
      case "0":
      case "r":
      case "R":
        event.preventDefault();
        setYaw(DEFAULT_YAW);
        setPitch(DEFAULT_PITCH);
        setZoom(DEFAULT_ZOOM);
        break;
    }
  }

  return (
    <section
      className="model-viewer"
      aria-labelledby={headingId}
      aria-describedby={descId}
      data-model-viewer=""
      data-format={format}
      data-view-mode={staticMode ? "static" : "interactive"}
      data-yaw={String(yaw)}
      data-pitch={String(pitch)}
    >
      <div className="model-viewer__header">
        <h3 id={headingId} className="model-viewer__title">
          <bdi>{label}</bdi>
        </h3>
        {state.kind === "ready" ? (
          <button
            type="button"
            className="button button--secondary"
            aria-pressed={staticMode}
            onClick={() => setStaticMode((prev) => !prev)}
          >
            {t(staticMode ? "modelViewer.mode.interactive" : "modelViewer.mode.static")}
          </button>
        ) : null}
      </div>

      {state.kind === "loading" ? (
        <p className="slot__empty" role="status">
          {t("modelViewer.loading")}
        </p>
      ) : state.kind === "invalid" ? (
        <p className="notice notice--error" role="alert">
          {t("modelViewer.invalid")}
        </p>
      ) : state.kind !== "ready" ? (
        <p className="slot__empty" role="status">
          <bdi>{empty}</bdi>
        </p>
      ) : (
        <>
          {staticMode ? (
            <figure className="model-viewer__figure">
              <svg
                className="model-viewer__svg"
                viewBox="0 0 320 220"
                role="img"
                aria-label={label}
                aria-describedby={descId}
              >
                <title>{label}</title>
                <desc>{description}</desc>
                {staticSvg?.kind === "points"
                  ? staticSvg.points.map((point, index) => (
                      <circle
                        // Static deterministic order for a single render.
                        // biome-ignore lint/suspicious/noArrayIndexKey: deterministic static points.
                        key={index}
                        cx={point.cx}
                        cy={point.cy}
                        r={2}
                        className="model-viewer__svg-point"
                        fillOpacity={point.opacity}
                      />
                    ))
                  : staticSvg?.faces.map((face, index) => (
                      <polygon
                        // Static deterministic order for a single render.
                        // biome-ignore lint/suspicious/noArrayIndexKey: deterministic static faces.
                        key={index}
                        points={face.points}
                        className="model-viewer__svg-face"
                        fillOpacity={face.opacity}
                      />
                    ))}
              </svg>
              <figcaption id={descId} className="model-viewer__caption">
                <bdi>{description}</bdi>
              </figcaption>
            </figure>
          ) : (
            <div className="model-viewer__stage">
              <canvas
                ref={canvasRef}
                className="model-viewer__canvas"
                width={480}
                height={320}
                tabIndex={0}
                role="img"
                aria-label={label}
                aria-describedby={descId}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onKeyDown={onCanvasKeyDown}
              />
              <p id={descId} className="model-viewer__caption">
                <bdi>{description}</bdi>
              </p>
            </div>
          )}

          <div
            className="model-viewer__controls"
            role="toolbar"
            aria-label={t("modelViewer.controls")}
          >
            <button
              type="button"
              className="button button--secondary"
              onClick={() => setYaw((prev) => normalizeAngle(prev - STEP_DEG))}
            >
              {t("modelViewer.rotateLeft")}
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => setYaw((prev) => normalizeAngle(prev + STEP_DEG))}
            >
              {t("modelViewer.rotateRight")}
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => setPitch((prev) => clampPitch(prev - STEP_DEG))}
            >
              {t("modelViewer.rotateUp")}
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => setPitch((prev) => clampPitch(prev + STEP_DEG))}
            >
              {t("modelViewer.rotateDown")}
            </button>
            <button
              type="button"
              className="button button--secondary"
              onClick={() => {
                setYaw(DEFAULT_YAW);
                setPitch(DEFAULT_PITCH);
                setZoom(DEFAULT_ZOOM);
              }}
            >
              {t("modelViewer.reset")}
            </button>
          </div>

          <p className="model-viewer__meta" aria-live="polite">
            {t("modelViewer.summary", {
              format: format.toUpperCase(),
              vertices: String(state.model.vertexCount),
              triangles: String(state.model.triangleCount),
              yaw: String(yaw),
              pitch: String(pitch),
            })}
          </p>
        </>
      )}
    </section>
  );
}

export function ModelPicker({
  resolved,
  ...props
}: ModelViewerProps & { resolved: readonly ModelChoice[] | undefined }) {
  const [selected, select] = useState<string>();
  const shown = resolved?.find((item) => item.id === selected) ?? resolved?.[0];
  const assetId = shown?.id;
  return (
    <>
      {resolved && resolved.length > 1 && (
        <label>
          {props.label}
          <select value={assetId} onChange={(event) => select(event.currentTarget.value)}>
            {resolved.map(({ id, displayName }, index) => (
              <option key={id} value={id}>
                {index + 1} · {displayName}
              </option>
            ))}
          </select>
        </label>
      )}
      {shown?.authorNotRecorded && <p>{translator(props.locale)("record.author.notRecorded")}</p>}
      <ModelViewer {...props} key={assetId} assetId={assetId} />
    </>
  );
}
