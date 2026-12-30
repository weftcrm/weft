// SPDX-License-Identifier: AGPL-3.0-only
import { ContactValuesDraft } from "./custom/values-state";

// Above the page of one contact, so that a draft follows its contact into the one it was merged into.
export default function ContactsLayout({ children }: { children: React.ReactNode }) {
  return <ContactValuesDraft>{children}</ContactValuesDraft>;
}
