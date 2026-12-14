// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { useSyncExternalStore } from "react";

// Only the hint depends on the platform. Both modifiers always work.
const subscribe = () => () => {};
const client = () => (/Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "⌘" : "Ctrl");
const server = () => "Ctrl";

export function ModifierKey() {
  const modifier = useSyncExternalStore(subscribe, client, server);
  return <kbd className="kbd kbd--modifier">{modifier}</kbd>;
}
