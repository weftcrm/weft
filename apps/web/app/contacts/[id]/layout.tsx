// SPDX-License-Identifier: AGPL-3.0-only
import { ContactValuesDraft } from "../../records/values-state";

// Next keeps this layout for one contact and starts a new one for another, so a draft never leaves
// its contact, not even for the one it was merged into.
export default function ContactLayout({ children }: { children: React.ReactNode }) {
  return <ContactValuesDraft>{children}</ContactValuesDraft>;
}
