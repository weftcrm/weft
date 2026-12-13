// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

/** A menu entry. It is marked as the current page in its section and below. */
export function NavLink({ href, children }: { href: string; children: ReactNode }) {
  const pathname = usePathname();
  const current = pathname === href || pathname?.startsWith(`${href}/`) === true;
  return (
    <Link
      href={href}
      className="shell__link"
      aria-current={current ? "page" : undefined}
      aria-label={href === "/" && typeof children === "string" ? children : undefined}
    >
      {children}
    </Link>
  );
}
