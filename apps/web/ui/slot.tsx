// SPDX-License-Identifier: AGPL-3.0-only
// A place in a page of the core where plugins add their views. The core names
// each place (for a contact, CONTACT_SLOTS of @weft/core) and draws it; the
// plugin-ui blocks come from the core's renderer.
import { type ReactNode, useId } from "react";

export function Slot({
  name,
  heading,
  children,
}: {
  name: string;
  heading: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="room__section slot" data-slot={name} aria-labelledby={id}>
      <h2 className="room__heading" id={id}>
        {heading}
      </h2>
      {children}
    </section>
  );
}
