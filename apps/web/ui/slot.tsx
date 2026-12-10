// SPDX-License-Identifier: AGPL-3.0-only
// A place in a page of the core where plugins add their views. The core names
// each place (for a contact, CONTACT_SLOTS of @weft/core) and draws it; the
// views of the plugins come later, as plugin-ui blocks drawn by the core
// (slice S27), never as scripts or styles of their own. Until a plugin fills
// it, the place says so.
import { useId } from "react";

export function Slot({ name, heading, empty }: { name: string; heading: string; empty: string }) {
  const id = useId();
  return (
    <section className="room__section slot" data-slot={name} aria-labelledby={id}>
      <h2 className="room__heading" id={id}>
        {heading}
      </h2>
      <p className="slot__empty">{empty}</p>
    </section>
  );
}
