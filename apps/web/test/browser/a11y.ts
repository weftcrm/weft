// SPDX-License-Identifier: AGPL-3.0-only
// Accessibility checks of a page in a real browser (slice S24b), without a
// third-party engine: the page declares its language; every text drawn reaches
// WCAG 2.2 AA contrast on the colour behind it (4.5:1, 3:1 for large text),
// text drawn below full opacity included (only a disabled control is exempt)
// and text on a background image reported, since it cannot be measured; every
// control, link and image has a name, from what is exposed only (hidden text
// does not name anything); the ARIA roles are structured as ARIA requires (a
// listbox owns options or groups of options and is never empty, an option
// sits in a listbox, and so on for the composite roles the app uses); every
// ID an ARIA attribute names exists, and an expanded combobox controls a list
// that is shown; and keyboard focus is visible, forced-colors mode included.
// Open dialogs are checked as drawn, so a test opens them first. A finding
// names the element and the rule, never a value of a field.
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
    // Disabled controls are drawn at 45%: WCAG 1.4.3 does not apply to them.
    const disabled = (el: Element) =>
      el.closest(
        "button:disabled, input:disabled, select:disabled, textarea:disabled, fieldset:disabled, [aria-disabled=true]",
      ) !== null;
    const visible = (el: Element) => {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.visibility === "hidden" || style.display === "none") return false;
        if (Number(style.opacity) === 0) return false;
        if (node.closest("[inert]") !== null) return false;
      }
      return true;
    };
    // The product of the opacities from the element up: the text is drawn at it.
    const opacity = (el: Element) => {
      let product = 1;
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        product *= Number(getComputedStyle(node).opacity);
      }
      return product;
    };
    // Exposed to assistive technology: not hidden, not aria-hidden, not in a
    // closed dialog or an inert subtree.
    const exposed = (el: Element) => {
      for (let node: Element | null = el; node !== null; node = node.parentElement) {
        if (node.getAttribute("aria-hidden") === "true" || node.hasAttribute("hidden")) {
          return false;
        }
        const style = getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden") return false;
      }
      return el.closest("dialog:not([open]), [inert]") === null;
    };
    // The text of an element as it is exposed: hidden descendants excluded.
    const exposedText = (el: Element): string => {
      let text = "";
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node !== null; node = walk.nextNode()) {
        const parent = node.parentElement;
        if (parent !== null && exposed(parent)) text += node.textContent ?? "";
      }
      return text;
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
      if (!visible(el) || disabled(el)) continue;
      const style = getComputedStyle(el);
      const fg = parse(style.color);
      const bg = background(el);
      if (fg === null) continue;
      if (bg === null) {
        findings.push({
          rule: "contrast",
          where: where(el),
          detail: "text on a background image cannot be measured",
        });
        continue;
      }
      const colour = over([fg[0], fg[1], fg[2], fg[3] * opacity(el)], bg);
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
      const text = el instanceof HTMLInputElement ? "" : exposedText(el);
      const svg = [...el.querySelectorAll("svg[aria-label], img[alt]")]
        .filter((child) => exposed(child))
        .map((child) => child.getAttribute("aria-label") ?? child.getAttribute("alt") ?? "")
        .join(" ");
      return (
        `${label}${byText}${labels.map((l) => exposedText(l)).join("")}${text}${svg}${el.getAttribute("title") ?? ""}`.trim() !==
        ""
      );
    };
    for (const el of document.querySelectorAll(
      "a[href], button, input:not([type=hidden]), select, textarea, [role=combobox]",
    )) {
      // A streaming route keeps the finished page in a [hidden] container.
      // Those controls are not on screen, same as a closed dialog or inert subtree.
      if (el.closest("dialog:not([open]), [inert], [hidden]") !== null) continue;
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

    // ARIA roles: the explicit one, or the implicit one of the elements the
    // app draws inside composite widgets. Generic elements are transparent.
    const IMPLICIT: Record<string, string> = {
      a: "link",
      button: "button",
      h1: "heading",
      h2: "heading",
      h3: "heading",
      h4: "heading",
      img: "img",
      input: "textbox",
      li: "listitem",
      ol: "list",
      p: "paragraph",
      select: "combobox",
      table: "table",
      textarea: "textbox",
      ul: "list",
    };
    const roleOf = (el: Element): string | null => {
      const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
      if (explicit) return explicit === "none" ? "presentation" : explicit;
      const tag = el.tagName.toLowerCase();
      if (tag === "a" && !el.hasAttribute("href")) return null;
      return IMPLICIT[tag] ?? null;
    };
    // The roles an element owns: its exposed descendants with a role, looking
    // through generic and presentational elements.
    const owned = (el: Element): Element[] => {
      const found: Element[] = [];
      for (const child of el.children) {
        if (!exposed(child)) continue;
        const role = roleOf(child);
        if (role === null || role === "presentation" || role === "generic") {
          found.push(...owned(child));
        } else found.push(child);
      }
      return found;
    };
    // What each composite role must own, and where each owned role must sit.
    const CHILDREN: Record<string, readonly string[]> = {
      listbox: ["option", "group"],
      menu: ["menuitem", "menuitemcheckbox", "menuitemradio", "group", "separator"],
      tablist: ["tab"],
      radiogroup: ["radio"],
      list: ["listitem"],
      tree: ["treeitem", "group"],
    };
    const PARENTS: Record<string, readonly string[]> = {
      option: ["listbox", "group"],
      tab: ["tablist"],
      menuitem: ["menu", "menubar", "group"],
      treeitem: ["tree", "group"],
      listitem: ["list", "group"],
    };
    for (const el of document.querySelectorAll("*")) {
      if (!exposed(el)) continue;
      const role = roleOf(el);
      if (role === null) continue;
      const required = CHILDREN[role];
      if (required !== undefined && el.getAttribute("aria-busy") !== "true") {
        const children = owned(el);
        // An empty list is allowed; an empty widget is not.
        if (children.length === 0 && role !== "list") {
          findings.push({ rule: "aria-children", where: where(el), detail: `empty ${role}` });
        }
        for (const child of children) {
          const childRole = roleOf(child) ?? "";
          const allowed =
            required.includes(childRole) &&
            // A group inside a listbox holds options only.
            !(
              role === "listbox" &&
              childRole === "group" &&
              owned(child).some((each) => roleOf(each) !== "option")
            );
          if (!allowed) {
            findings.push({
              rule: "aria-children",
              where: where(el),
              detail: `${role} owns ${childRole || where(child)}`,
            });
          }
        }
      }
      const parents = PARENTS[role];
      if (parents !== undefined) {
        let parent = el.parentElement;
        let parentRole: string | null = null;
        while (parent !== null) {
          parentRole = roleOf(parent);
          if (parentRole !== null && parentRole !== "presentation" && parentRole !== "generic")
            break;
          parent = parent.parentElement;
        }
        if (parentRole === null || !parents.includes(parentRole)) {
          findings.push({
            rule: "aria-parent",
            where: where(el),
            detail: `${role} in ${parentRole ?? "nothing"}`,
          });
        }
      }
      // Every ID an ARIA attribute names exists.
      for (const name of ["aria-controls", "aria-labelledby", "aria-describedby", "aria-owns"]) {
        const ids = el.getAttribute(name)?.trim();
        if (!ids) continue;
        for (const id of ids.split(/\s+/)) {
          if (document.getElementById(id) === null) {
            findings.push({ rule: "aria-reference", where: where(el), detail: `${name} ${id}` });
          }
        }
      }
      const active = el.getAttribute("aria-activedescendant");
      if (active && document.getElementById(active) === null) {
        findings.push({
          rule: "aria-reference",
          where: where(el),
          detail: "aria-activedescendant",
        });
      }
      // An expanded combobox controls a list that is shown.
      if (role === "combobox" && el.getAttribute("aria-expanded") === "true") {
        const controlled = document.getElementById(el.getAttribute("aria-controls") ?? "");
        if (controlled === null || !exposed(controlled)) {
          findings.push({
            rule: "aria-combobox",
            where: where(el),
            detail: "expanded without a shown list",
          });
        }
      }
    }
    return findings;
  });
}

/** The page passes every check. */
export async function expectAccessible(page: Page, label: string): Promise<void> {
  // Wait out the loading shell. A disabled submit also sets aria-busy and stays
  // that way, so the wait is the shell inside main, not that button.
  await page.locator("main [aria-busy='true']:not(.submit)").waitFor({ state: "hidden" });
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
