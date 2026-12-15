// SPDX-License-Identifier: AGPL-3.0-only
import type { MessageKey, Translate } from "../../i18n/translate";

const LABELS = {
  "core.contact.custom_value_changed": "custom.history",
  "core.contact.private_custom_value_changed": "custom.history",
  "core.contact.created": "history.action.created",
  "core.contact.note_added": "history.action.noted",
  "core.contact.phone_changed": "history.action.phone",
  "core.contact.status_changed": "history.action.status",
  "core.contact.became_customer": "history.action.customer",
  "core.contact.merged": "history.action.merged",
  "core.contact.unmerged": "history.action.unmerged",
  "core.contact.relation_changed": "history.action.relation",
  "core.contact.activity_added": "history.action.activity",
  "core.contact.task_changed": "history.action.task",
  "core.contact.file_added": "history.action.fileAdded",
  "core.contact.file_removed": "history.action.fileRemoved",
  "core.contact.file_restored": "history.action.fileRestored",
  "core.contact.file_capability_created": "history.action.fileLinked",
  "core.contact.file_capability_revoked": "history.action.fileRevoked",
  "core.contact_status.created": "history.action.statusCreated",
  "core.contact_status.changed": "history.action.statusEdited",
  "core.contact_status.moved": "history.action.statusMoved",
  "core.deal.created": "history.action.dealCreated",
  "core.deal.moved": "history.action.dealMoved",
  "core.deal_stage.changed": "history.action.dealStageChanged",
  "core.deal_stage.created": "history.action.dealStageCreated",
  "core.deal_stage.moved": "history.action.dealStageMoved",
  "core.quote.created": "history.action.quoteCreated",
  "core.quote_line.added": "history.action.quoteLineAdded",
  "core.quote_line.removed": "history.action.quoteLineRemoved",
  "core.company_theme.changed": "history.action.themeChanged",
  "core.plugin.disabled": "history.plugin.disabled",
  "core.plugin.enabled": "history.plugin.enabled",
  "core.plugin.installed": "history.plugin.installed",
  "core.plugin.integrity_mismatch": "history.plugin.integrityMismatch",
  "core.plugin.purged": "history.plugin.purged",
  "core.plugin.restored": "history.plugin.restored",
  "core.plugin.uninstalled": "history.plugin.uninstalled",
  "core.record_type.defined": "records.history.defined",
  "core.record_type.versioned": "records.history.versioned",
  "core.record.created": "records.history.created",
  "core.record.changed": "records.history.changed",
  "core.record.deleted": "records.history.deleted",
  "core.record.link_added": "records.history.linked",
  "core.record.link_removed": "records.history.unlinked",
} as const satisfies Record<string, MessageKey>;

export function historyActionLabel(t: Translate, action: string): string | undefined {
  const key = Object.hasOwn(LABELS, action) ? LABELS[action as keyof typeof LABELS] : undefined;
  return key === undefined ? undefined : t(key);
}
