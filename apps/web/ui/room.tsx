// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from "react";

/** One section of the app: a title, a short line about it, then its content. */
export function Room({
  title,
  intro,
  children,
}: {
  title: string;
  intro: string;
  children?: ReactNode;
}) {
  return (
    <main className="room">
      <header className="room__header">
        <h1 className="room__title">{title}</h1>
        <p className="room__intro">{intro}</p>
      </header>
      {children}
    </main>
  );
}
