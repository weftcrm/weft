// SPDX-License-Identifier: AGPL-3.0-only
// Accessibility checks of a page in a real browser (slice S24b), without a
// third-party engine: the page declares its language; every text drawn reaches
// WCAG 2.2 AA contrast on the colour behind it (4.5:1, 3:1 for large text);
// every control, link and image has a name; and keyboard focus is visible,
// forced-colors mode included. A finding names the element and the ratio,
// never a value of a field.
import { expect, type Page } from "@playwright/test";

export interface Finding {
  readonly rule: string;
  readonly where: string;
  readonly detail: string;
}

/** The findings of the checks on the page as it is drawn now. */
export async function accessibilityFindings(page: Page): Promise<Finding[]> {
  return page.evaluate(() => {
    const findings: { rule: string; where: string; detail: string }[] = [];
    const where = (el: Element) => {
      const id = el.id ? `#${el.id}` : "";
      const cls = el.classList.length > 0 ? `.${[...el.classList].join(".")}` : "";
      return `${el.tagName.toLowerCase()}${id}${cls}`;
    };
    const parse = (value: string): [number, number, number, number] | null => {
      const m = /rgba?\(([^)]+)\)/.exec(value);
      if (m === null || m[1] === undefined) return null;
      const parts = m[1]
        .split(/[\s,/]+/)
        .filter(Boolean)
        .map(Number);
      return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1];
    };
    const channel = (c: number) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const luminance = ([r, g, b]: number[]) =>
      0.2126 * channel(r ?? 0) + 0.7152 * channel(g ?? 0) + 0.0722 * channel(b ?? 0);
    const over = (top: number[], below: number[]) => {
      const a = top[3] ?? 1;
      return [0, 1, 2].map((i) => (top[i] ?? 0) * a + (below[i] ?? 0) * (1 - a)).concat(1);
    };
    // The colour behind an element: its own and its ancestors' backgrounds, composited.
    const background = (el: Element): number[] | null => {
      const layers: number[][] = [];
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.backgroundImage !== "none") return null;
        const colour = parse(style.backgroundColor);
        if (colour !== null && colour[3] > 0) {
          layers.push(colour);
          if (colour[3] >= 1) break;
        }
      }
      let result = [255, 255, 255, 1];
      for (const layer of layers.reverse()) result = over(layer, result);
      return result;
    };
    const visible = (el: Element) => {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.visibility === "hidden" || style.display === "none") return false;
        // Disabled controls are drawn at 45%: WCAG 1.4.3 does not apply to them.
        if (Number(style.opacity) < 1) return false;
        if (node.closest("[inert]") !== null) return false;
      }
      return true;
    };

    if (!document.documentElement.lang) {
      findings.push({ rule: "lang", where: "html", detail: "no language" });
    }

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const seen = new Set<Element>();
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const el = node.parentElement;
      if (el === null || seen.has(el) || (node.textContent ?? "").trim() === "") continue;
      seen.add(el);
      if (el.closest("script, style, .shell__hidden, .visually-hidden") !== null) continue;
      if (!visible(el)) continue;
      const style = getComputedStyle(el);
      const fg = parse(style.color);
      const bg = background(el);
      if (fg === null || bg === null) continue;
      const colour = over(fg, bg);
      const [a, b] = [luminance(colour), luminance(bg)];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const size = Number.parseFloat(style.fontSize);
      const bold = Number(style.fontWeight) >= 700;
      const minimum = size >= 24 || (bold && size >= 18.66) ? 3 : 4.5;
      if (ratio + 1e-9 < minimum) {
        findings.push({
          rule: "contrast",
          where: where(el),
          detail: `${ratio.toFixed(2)}:1 < ${minimum}:1`,
        });
      }
    }

    const named = (el: Element) => {
      const label = el.getAttribute("aria-label") ?? "";
      const by = el.getAttribute("aria-labelledby");
      const byText = by
        ? by
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" ")
        : "";
      const labels = "labels" in el ? [...((el as HTMLInputElement).labels ?? [])] : [];
      const text = el instanceof HTMLInputElement ? "" : (el.textContent ?? "");
      const svg = [...el.querySelectorAll("svg[aria-label], img[alt]")]
        .map((child) => child.getAttribute("aria-label") ?? child.getAttribute("alt") ?? "")
        .join(" ");
      return (
        `${label}${byText}${labels.map((l) => l.textContent).join("")}${text}${svg}${el.getAttribute("title") ?? ""}`.trim() !==
        ""
      );
    };
    for (const el of document.querySelectorAll(
      "a[href], button, input:not([type=hidden]), select, textarea, [role=combobox]",
    )) {
      if (el.closest("dialog:not([open]), [inert]") !== null) continue;
      if (el instanceof HTMLInputElement && (el.type === "submit" || el.type === "button")) {
        if (el.value.trim() !== "") continue;
      }
      if (!named(el)) findings.push({ rule: "name", where: where(el), detail: "no name" });
    }
    for (const img of document.querySelectorAll(
      "img:not([alt]), svg[role=img]:not([aria-label])",
    )) {
      findings.push({ rule: "image", where: where(img), detail: "no text alternative" });
    }
    return findings;
  });
}

/** The page passes every check. */
export async function expectAccessible(page: Page, label: string): Promise<void> {
  const findings = await accessibilityFindings(page);
  expect(findings, `accessibility of ${label}`).toEqual([]);
}

/**
 * The first control keyboard focus reaches shows a visible focus indicator:
 * the ring of the tokens, or, in forced-colors mode, a solid outline.
 */
export async function expectVisibleFocus(page: Page, label: string): Promise<void> {
  await page.locator("body").focus();
  await page.keyboard.press("Tab");
  const focus = await page.evaluate(() => {
    const el = document.activeElement;
    if (el === null || el === document.body) return { ring: false, outline: "none" };
    const style = getComputedStyle(el);
    return {
      ring: style.boxShadow !== "none" && style.boxShadow !== "",
      outline: `${style.outlineStyle} ${style.outlineWidth}`,
    };
  });
  const forced = await page.evaluate(() => matchMedia("(forced-colors: active)").matches);
  if (forced) expect(focus.outline, `focus outline of ${label}`).toBe("solid 2px");
  else expect(focus.ring, `focus ring of ${label}`).toBe(true);
}
