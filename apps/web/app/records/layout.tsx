// SPDX-License-Identifier: AGPL-3.0-only
import { FieldDrafts } from "./draft-state";

export default function RecordsLayout({ children }: { children: React.ReactNode }) {
  return <FieldDrafts>{children}</FieldDrafts>;
}
