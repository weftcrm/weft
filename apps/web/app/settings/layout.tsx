// SPDX-License-Identifier: AGPL-3.0-only
import { FieldDrafts } from "../records/draft-state";

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return <FieldDrafts>{children}</FieldDrafts>;
}
