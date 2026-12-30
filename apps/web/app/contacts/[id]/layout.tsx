// SPDX-License-Identifier: AGPL-3.0-only
import { ContactValuesDraft } from "../custom/values-state";

export default function ContactLayout({ children }: { children: React.ReactNode }) {
  return <ContactValuesDraft>{children}</ContactValuesDraft>;
}
