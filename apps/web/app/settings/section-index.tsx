// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useEffect, useRef, useState } from "react";
import { Icon, type IconName } from "../../ui/icon";

export interface SettingsLink {
  href: string;
  label: string;
  icon: IconName;
}

/** All destinations are server-rendered links. Only the current location
 * and the compact screen disclosure need a client. */
export function SectionIndex({
  label,
  groups,
}: {
  label: string;
  groups: readonly { label: string; links: SettingsLink[] }[];
}) {
  const toggle = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState<string>();
  useEffect(() => {
    const links = groups
      .flatMap((group) => group.links)
      .filter((link) => link.href.startsWith("#"));
    const sections = links.flatMap((link) => {
      const section = document.getElementById(link.href.slice(1))?.closest("section");
      return section ? [{ section, href: link.href }] : [];
    });
    let frame = 0;
    function update() {
      frame = 0;
      const line = Math.min(180, window.innerHeight / 3);
      const current =
        sections.findLast((entry) => entry.section.getBoundingClientRect().top <= line) ??
        sections[0];
      setActive(current?.href);
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }
    update();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [groups]);

  useEffect(() => {
    const menu = toggle.current?.parentElement;
    if (!expanded || !menu) return;
    function close(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      setExpanded(false);
      toggle.current?.focus();
    }
    function leave(event: FocusEvent) {
      if (event.relatedTarget instanceof Node && !menu?.contains(event.relatedTarget))
        setExpanded(false);
    }
    menu.addEventListener("keydown", close);
    menu.addEventListener("focusout", leave);
    return () => {
      menu.removeEventListener("keydown", close);
      menu.removeEventListener("focusout", leave);
    };
  }, [expanded]);

  return (
    <nav className="settings-index" aria-label={label}>
      <button
        ref={toggle}
        className="button settings-index__toggle"
        type="button"
        aria-expanded={expanded}
        aria-controls="settings-links"
        aria-label={label}
        onClick={() => setExpanded(!expanded)}
      >
        <Icon name="list" />
        {label}
        <Icon name="chevron-down" size={15} />
      </button>
      <div id="settings-links">
        {groups.map((group) =>
          group.links.length ? (
            <div key={group.label}>
              <p className="eyebrow">{group.label}</p>
              <ul>
                {group.links.map(({ href, label, icon }) => (
                  <li key={href}>
                    <a
                      href={href}
                      aria-label={label}
                      aria-current={active === href ? "location" : undefined}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                          return;
                        setExpanded(false);
                        if (!href.startsWith("#")) return;
                        const target = document.getElementById(href.slice(1));
                        if (target) {
                          target.tabIndex = -1;
                          target.focus({ preventScroll: true });
                        }
                      }}
                    >
                      <Icon name={icon} size={16} />
                      {label}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ) : null,
        )}
      </div>
    </nav>
  );
}
