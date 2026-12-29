// SPDX-License-Identifier: AGPL-3.0-only
import { SettingsDraft } from "../contacts/custom/draft-state";

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return <SettingsDraft>{children}</SettingsDraft>;
}
