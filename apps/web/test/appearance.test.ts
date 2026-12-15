// SPDX-License-Identifier: AGPL-3.0-only
// Appearance on the web (slice S24b): the app's tokens are the design's, the
// root element carries the mode and the company theme, the forms are read with
// the one validator, and no font comes from a third party.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_APPEARANCE } from "@weft/core";
import { PRESETS, ratio, SWATCHES } from "@weft/theme";
import { describe, expect, it } from "vitest";
import {
  MODE_SCRIPT,
  navigationTokens,
  preferencesAnswer,
  readPreferencesForm,
  readThemeForm,
  rootAttributes,
  themeAnswer,
} from "../lib/appearance";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const APP = join(import.meta.dirname, "..", "app");

function form(entries: readonly (readonly [string, string])[]): FormData {
  const data = new FormData();
  for (const [name, value] of entries) data.append(name, value);
  return data;
}

describe("the app's design tokens", () => {
  it("keeps the navigation readable at both mixing extremes and for every swatch", () => {
    for (const accent of [
      "#000000",
      "#FFFFFF",
      "#10786A",
      "#8A3262",
      "#FF9558",
      ...SWATCHES.map((swatch) => swatch.hex),
      ...Object.values(PRESETS).map((theme) => theme.accent),
    ]) {
      const theme = { ...PRESETS.indigo, accent };
      const light = navigationTokens(theme, "light");
      const dark = navigationTokens(theme, "dark");
      expect(light["--nav-ink"]).not.toBe(dark["--nav-ink"]);
      for (const t of [light, dark]) {
        for (const bg of [t["--nav-ink"], t["--nav-hover"], t["--nav-active"]]) {
          for (const fg of [t["--nav-key"], t["--nav-text"], t["--nav-bright"]]) {
            expect(ratio(fg, bg)).toBeGreaterThanOrEqual(4.5);
          }
          expect(ratio(t["--nav-mark"], bg)).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it("are byte for byte the generated tokens of design/identity", () => {
    expect(readFileSync(join(APP, "tokens.css"), "utf8")).toBe(
      readFileSync(join(ROOT, "design", "identity", "weft-tokens.css"), "utf8"),
    );
  });

  it("give the system choice the dark tokens through CSS when the head script cannot run", () => {
    const tokens = readFileSync(join(APP, "tokens.css"), "utf8");
    const dark = /\n\[data-mode="dark"\] \{\n([\s\S]*?)\n\}\n/.exec(tokens)?.[1];
    expect(dark, "the dark block of tokens.css").toBeDefined();
    const system = readFileSync(join(APP, "tokens-system.css"), "utf8");
    const block =
      /@media \(prefers-color-scheme: dark\) \{\n {2}:root\[data-mode-choice="system"\]:not\(\[data-mode\]\) \{\n([\s\S]*?)\n {2}\}\n\}\n$/.exec(
        system,
      )?.[1];
    expect(block).toBe(
      (dark ?? "")
        .split("\n")
        .map((line) => (line === "" ? line : `  ${line}`))
        .join("\n"),
    );
    // Loaded after the tokens, by the root layout.
    const layout = readFileSync(join(APP, "layout.tsx"), "utf8");
    expect(layout.indexOf('import "./tokens-system.css";')).toBeGreaterThan(
      layout.indexOf('import "./tokens.css";'),
    );
  });

  it("are the only colours of the core's stylesheet: no hex value outside tokens.css", () => {
    const css = readdirSync(APP)
      .filter((name) => name.endsWith(".css") && !name.startsWith("tokens"))
      .map((name) => readFileSync(join(APP, name), "utf8"))
      .join("\n");
    expect(css.match(/#[0-9a-fA-F]{3,8}\b/g)).toBeNull();
    expect(css).not.toMatch(/--color-|var\(--radius\)/);
  });

  it("load every font from the app itself, with its licence beside it", () => {
    const css = readFileSync(join(APP, "fonts.css"), "utf8");
    const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map(([, url]) => url ?? "");
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^\.\/fonts\/[a-z-]+-wght-normal\.woff2$/);
    expect(css).not.toMatch(/@import|https?:/);
    const files = readdirSync(join(APP, "fonts"));
    for (const family of ["inter", "jetbrains-mono", "geist", "ibm-plex-sans", "nunito"]) {
      expect(files).toContain(`${family}.OFL.txt`);
      expect(files).toContain(`${family}-latin-wght-normal.woff2`);
    }
    for (const url of urls) expect(files).toContain(url.slice("./fonts/".length));
  });
});

describe("the root element", () => {
  it("leaves the mode to the head script with the system choice, and writes the theme", () => {
    const root = rootAttributes(DEFAULT_APPEARANCE);
    expect(root["data-mode"]).toBeUndefined();
    expect(root["data-mode-choice"]).toBe("system");
    expect(root["data-theme"]).toBe("company");
    expect(root["data-shortcuts"]).toBe("on");
    expect(root.style["--theme-default-light"]).toBe("#4f5bd5");
    expect(root.style["--theme-text-dark"]).toBe("#adb6ff");
    expect(root.style["--radius-base"]).toBe("6px");
    expect(root.style["--text-scale"]).toBe("1");
  });

  it("writes a light or dark choice itself, the switch, and a ready theme's inputs", () => {
    const root = rootAttributes({
      ...DEFAULT_APPEARANCE,
      mode: "dark",
      singleKey: false,
      theme: PRESETS.warm,
    });
    expect(root["data-mode"]).toBe("dark");
    expect(root["data-mode-choice"]).toBe("dark");
    expect(root["data-shortcuts"]).toBe("off");
    expect(root.style["--radius-base"]).toBe("10px");
    expect(root.style["--font-sans"]).toBe('"Nunito", "Inter", system-ui, sans-serif');
    expect(root.style["--text-scale"]).toBe("1.12");
  });

  it("resolves the system choice before the first paint, and follows the system after", () => {
    const attributes = new Map<string, string>([["data-mode-choice", "system"]]);
    let listener: (() => void) | undefined;
    const media = { matches: true, addEventListener: (_: string, f: () => void) => (listener = f) };
    const document = {
      documentElement: {
        getAttribute: (name: string) => attributes.get(name) ?? null,
        setAttribute: (name: string, value: string) => attributes.set(name, value),
      },
    };
    const window = { matchMedia: (query: string) => (query.includes("dark") ? media : null) };
    new Function("document", "window", MODE_SCRIPT)(document, window);
    expect(attributes.get("data-mode")).toBe("dark");
    media.matches = false;
    listener?.();
    expect(attributes.get("data-mode")).toBe("light");
    // A later choice of the person wins over the system.
    attributes.set("data-mode-choice", "dark");
    attributes.set("data-mode", "dark");
    listener?.();
    expect(attributes.get("data-mode")).toBe("dark");
  });
});

describe("preferences form", () => {
  it("reads a mode of the three and the single-key box", () => {
    expect(readPreferencesForm(form([["mode", "dark"]]))).toEqual({
      ok: true,
      value: { mode: "dark", singleKey: false },
    });
    expect(
      readPreferencesForm(
        form([
          ["mode", "system"],
          ["singleKey", "on"],
        ]),
      ),
    ).toEqual({
      ok: true,
      value: { mode: "system", singleKey: true },
    });
  });

  it("refuses another mode, a repeated one, and a box sent with another value", () => {
    expect(readPreferencesForm(form([["mode", "auto"]]))).toEqual({ ok: false, error: "mode" });
    expect(readPreferencesForm(form([]))).toEqual({ ok: false, error: "mode" });
    expect(
      readPreferencesForm(
        form([
          ["mode", "dark"],
          ["mode", "light"],
        ]),
      ),
    ).toEqual({ ok: false, error: "mode" });
    expect(
      readPreferencesForm(
        form([
          ["mode", "dark"],
          ["singleKey", "true"],
        ]),
      ),
    ).toEqual({ ok: false, error: "singleKey" });
    expect(
      readPreferencesForm(
        form([
          ["mode", "dark"],
          ["singleKey", "on"],
          ["singleKey", "on"],
        ]),
      ),
    ).toEqual({ ok: false, error: "singleKey" });
  });
});

describe("theme form", () => {
  const warm = [
    ["accent", "#b4532a"],
    ["label", "auto"],
    ["font", "nunito"],
    ["size", "large"],
    ["radius", "10"],
  ] as const;

  it("reads the ready theme Caldo exactly", () => {
    expect(readThemeForm(form(warm))).toEqual({
      ok: true,
      value: { ...PRESETS.warm, expectedRevision: null },
    });
    // With the revision of the theme the editor was opened on.
    const revision = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
    expect(readThemeForm(form([...warm, ["revision", revision]]))).toEqual({
      ok: true,
      value: { ...PRESETS.warm, expectedRevision: revision },
    });
    expect(readThemeForm(form([...warm, ["revision", ""]]))).toEqual({
      ok: true,
      value: { ...PRESETS.warm, expectedRevision: null },
    });
  });

  it("refuses a colour that fails the validator, as the server and the database do", () => {
    const yellow = form(warm.map(([name, value]) => [name, name === "accent" ? "#FFD60A" : value]));
    expect(readThemeForm(yellow)).toEqual({ ok: false, error: "contrast" });
  });

  it("names the first malformed setting only", () => {
    const with_ = (name: string, value: string) =>
      readThemeForm(form(warm.map(([n, v]) => [n, n === name ? value : v])));
    expect(with_("accent", "red")).toEqual({ ok: false, error: "accent" });
    expect(with_("label", "black")).toEqual({ ok: false, error: "label" });
    expect(with_("font", "comic-sans")).toEqual({ ok: false, error: "font" });
    expect(with_("size", "huge")).toEqual({ ok: false, error: "size" });
    expect(with_("radius", "15")).toEqual({ ok: false, error: "radius" });
    expect(with_("radius", "-1")).toEqual({ ok: false, error: "radius" });
    expect(readThemeForm(form([...warm, ["accent", "#4F5BD5"]]))).toEqual({
      ok: false,
      error: "accent",
    });
  });

  it("answers at fixed addresses", () => {
    expect(themeAnswer("contrast")).toBe("/settings/appearance?theme=contrast");
    expect(preferencesAnswer("saved")).toBe("/settings?preferences=saved#settings-preferences");
  });
});
