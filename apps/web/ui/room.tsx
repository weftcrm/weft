// SPDX-License-Identifier: AGPL-3.0-only
import type { ReactNode } from "react";
import { Logo } from "./logo";
import { Loom } from "./loom";

/** One section of the app: a title, a short line about it, then its content. */
export function Room({
  title,
  intro,
  children,
  actions,
  leading,
  before,
  titleAside,
  variant,
}: {
  title: string;
  intro: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  leading?: ReactNode;
  before?: ReactNode;
  /** Sits on the same line as the title, for a status badge beside a name. */
  titleAside?: ReactNode;
  variant?:
    | "entry"
    | "directory"
    | "record"
    | "records"
    | "agenda"
    | "home"
    | "settings"
    | "editor"
    | "sales"
    | "compose"
    | "notifications"
    | "plugin";
}) {
  const entry = variant === "entry";
  return (
    <main className={variant ? `room room--${variant}` : "room"}>
      {entry ? <Loom variant="entry" /> : null}
      <div className={entry ? "entry__body" : "room__body"}>
        {entry ? (
          <a href="/" className="entry__brand">
            <Logo className="logo" />
          </a>
        ) : null}
        {before}
        <header className="room__header">
          {leading}
          <div className="room__identity">
            <div className="room__name">
              <h1 className="room__title">{title}</h1>
              {titleAside}
            </div>
            {intro ? <p className="room__intro">{intro}</p> : null}
          </div>
          {actions}
        </header>
        {children}
      </div>
    </main>
  );
}
