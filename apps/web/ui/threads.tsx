// SPDX-License-Identifier: AGPL-3.0-only

/** Five fibres per ribbon, traced from the site's Loom. The masks keep the
 * over-under crossings and leave the ink to the current navigation theme. */
export function Threads() {
  return (
    <div className="shell__threads" aria-hidden="true">
      <div className="loom--rail">
        <span className="loom__core" />
        <span className="loom__plugins" />
        <span className="loom__ai" />
      </div>
    </div>
  );
}
