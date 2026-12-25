// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useRef } from "react";

/** A menu entry. It is marked as the current page in its section and below. */
export function NavLink({
  href,
  children,
  label,
}: {
  href: string;
  children: ReactNode;
  label?: string;
}) {
  const pathname = usePathname();
  const current = pathname === href || pathname?.startsWith(`${href}/`) === true;
  const link = useRef<HTMLAnchorElement>(null);
  // On a phone the bar can be longer than the screen.
  useEffect(() => {
    if (current) link.current?.scrollIntoView?.({ block: "nearest", inline: "center" });
  }, [current]);
  return (
    <Link
      ref={link}
      href={href}
      className="shell__link"
      aria-current={current ? "page" : undefined}
      aria-label={label ?? (typeof children === "string" ? children : undefined)}
      title={label ?? (typeof children === "string" ? children : undefined)}
    >
      {children}
    </Link>
  );
}
