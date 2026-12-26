// SPDX-License-Identifier: AGPL-3.0-only
// Only the MCP process needs these registry entry points. The OAuth
// back-channel continues to import the transport-only module.

export type { PersonActor } from "./actions.ts";
export {
  ACTIVITY_KINDS,
  ActivityInputError,
  addContactActivity,
  appointmentChangeInput,
  changeContactAppointment,
  changeContactTask,
  taskChangeInput,
} from "./activities.ts";
export { ActionDeniedError, ActionFailedError } from "./audit.ts";
export type { OrderChange, ReviewRequest } from "./confirmations.ts";
export { setContactCustomValue } from "./contact-custom.ts";
export { contactRelationChange, setContactRelation } from "./contact-relations.ts";
export {
  ContactStatusInputError,
  markContactCustomer,
  setContactStatus,
} from "./contact-statuses.ts";
export {
  addContactNote,
  CONTACT_KINDS,
  CONTACT_LIMITS,
  CONTACT_SOURCES,
  ContactInputError,
  createContact,
} from "./contacts.ts";
export { performAction as performPluginAction } from "./core-actions.ts";
export { createDeal, DealDeniedError, DealInputError, moveDeal } from "./deals.ts";
export { FileInputError } from "./file-limits.ts";
export { restoreContactFile } from "./files.ts";
export { changeContactPhone, HistoryInputError, undoHistory } from "./history.ts";
export { QuoteSalesOffError, salesBarrierReady, salesDiscoveryBarrier } from "./quote-gate.ts";
export {
  addQuoteLine,
  createQuote,
  QuoteDeniedError,
  QuoteDiscountError,
  QuoteInputError,
  QuoteLineRefusedError,
  QuoteNumberTakenError,
  QuoteTaxError,
} from "./quotes.ts";
export { RecordInputError } from "./record-json.ts";
export { UnseenTextError } from "./unseen.ts";
