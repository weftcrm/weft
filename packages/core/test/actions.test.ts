// SPDX-License-Identifier: AGPL-3.0-only
// The registry and authorize() without a database. Tests build their own
// registries with createActionRegistry() from the module itself: the package
// exports only the registry of the core.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  type ActionDef,
  ActionRegistrationError,
  isDataStatement,
  MAX_ACTION_VERSION,
  parseActionRef,
} from "../src/actions.ts";
import * as adminEntry from "../src/admin.ts";
import { createActionRegistry } from "../src/audit.ts";
import * as coreEntry from "../src/index.ts";
import {
  ACCOUNT_UNLOCKED_REF,
  ActionDeniedError,
  type Actor,
  authorize,
  CORE_ACTIONS,
  INSTALL_CODE_ISSUED_REF,
  INSTALLED_REF,
  INSTALLER,
  LOCKOUT_SETTINGS_CHANGED_REF,
  OWNER_CREATED_REF,
  OWNER_SETTINGS,
  PASSWORD_CHANGE_REFUSED_REF,
  PASSWORD_CHANGED_REF,
  PASSWORD_RESET_COMPLETED_REF,
  PASSWORD_RESET_REQUESTED_REF,
  PERSON_CREATED_REF,
  PERSON_DEACTIVATED_REF,
  PERSON_REACTIVATED_REF,
  PERSON_ROLES_SET_REF,
  PERSON_SECOND_FACTOR_RESET_REF,
  PERSON_SITES_SET_REF,
  performAction,
  ROLE_SECOND_FACTOR_SET_REF,
  SIGN_IN,
  SIGN_IN_PASSWORD_REFUSED_REF,
  SITE_CREATED_REF,
  TWO_FACTOR_CODE_REFUSED_REF,
  TWO_FACTOR_ENROLLED_REF,
  TWO_FACTOR_ENROLMENT_REFUSED_REF,
  TWO_FACTOR_RECOVERY_USED_REF,
  TWO_FACTOR_VERIFIED_REF,
} from "../src/index.ts";
import * as testingEntry from "../src/testing.ts";

const noop = async () => ({});

/** A valid definition, with `overrides` applied. */
function action(overrides: Record<string, unknown> = {}): ActionDef {
  return {
    id: "test.site.added",
    version: 1,
    target: "company",
    allow: { system: ["installer"] },
    undo: { kind: "none", reason: "A test event changes nothing." },
    run: noop,
    ...overrides,
  } as ActionDef;
}

/** The problems createActionRegistry reports for `definitions`. */
function refusal(definitions: unknown[]): readonly string[] {
  try {
    createActionRegistry(definitions as ActionDef[]);
  } catch (error) {
    expect(error).toBeInstanceOf(ActionRegistrationError);
    return (error as ActionRegistrationError).problems;
  }
  throw new Error("the registry accepted the definitions");
}

/** Every object and function reachable from `roots` through own data properties. */
function reachable(roots: readonly unknown[]): unknown[] {
  const seen = new Set<unknown>();
  const queue = [...roots];
  while (queue.length > 0) {
    const value = queue.shift();
    if (value === null || (typeof value !== "object" && typeof value !== "function")) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (descriptor !== undefined && "value" in descriptor) queue.push(descriptor.value);
    }
  }
  return [...seen];
}

describe("action registry", () => {
  it("registers actions that declare how they are undone", () => {
    const registry = createActionRegistry([
      action({ id: "test.site.add", undo: { kind: "inverse", action: "test.site.remove@1" } }),
      action({ id: "test.site.remove", undo: { kind: "inverse", action: "test.site.add@1" } }),
      action({ id: "test.site.add", version: 2, undo: { kind: "none", reason: "Kept forever." } }),
    ]);
    expect(registry.refs).toEqual(["test.site.add@1", "test.site.add@2", "test.site.remove@1"]);
    expect(registry.describe("test.site.add@1")).toEqual({
      ref: "test.site.add@1",
      id: "test.site.add",
      version: 1,
      target: "company",
      allow: { system: ["installer"] },
      undo: { kind: "inverse", action: "test.site.remove@1" },
    });
    expect(registry.describe("test.site.add@2")?.undo).toEqual({
      kind: "none",
      reason: "Kept forever.",
    });
    expect(registry.describe("test.site.add")).toBeUndefined();
  });

  it("refuses an action without an undo declaration", () => {
    const { undo: _undo, ...withoutUndo } = action();
    expect(refusal([withoutUndo])).toEqual([
      'action "test.site.added" declares no undo: every action says how it is undone, { kind: "inverse", action: "<id>@<version>" } or { kind: "none", reason: "..." }',
    ]);
    // One bad definition refuses the whole set: nothing is half registered.
    expect(refusal([action({ id: "test.fine" }), withoutUndo])).toHaveLength(1);
  });

  it("refuses an undo declaration that is malformed", () => {
    expect(
      refusal([
        action({ id: "test.a", undo: "none" }),
        action({ id: "test.b", undo: { kind: "later" } }),
        action({ id: "test.c", undo: { kind: "none" } }),
        action({ id: "test.d", undo: { kind: "none", reason: "   " } }),
        action({ id: "test.e", undo: { kind: "inverse", action: "test.f" } }),
        action({ id: "test.g", undo: { kind: "inverse", action: "test.h@1", reason: "x" } }),
        action({ id: "test.i", undo: { kind: "none", reason: "x", action: "test.h@1" } }),
      ]),
    ).toEqual([
      'action "test.a" has an undo declaration that is not an object',
      'action "test.b" has an undo of unknown kind: use "inverse" or "none"',
      'action "test.c" cannot be undone but gives no reason',
      'action "test.d" cannot be undone but gives no reason',
      'action "test.e" names its inverse action as "<id>@<version>"',
      'action "test.g" has an inverse undo with properties other than kind and action',
      'action "test.i" has a "none" undo with properties other than kind and reason',
    ]);
  });

  it("refuses an inverse that is not registered", () => {
    expect(
      refusal([
        action({ id: "test.site.add", undo: { kind: "inverse", action: "test.site.remove@1" } }),
      ]),
    ).toEqual(["test.site.add@1 names the inverse test.site.remove@1, which is not registered"]);
  });

  it("refuses the same id and version twice", () => {
    expect(refusal([action(), action()])).toEqual(["test.site.added@1 is registered twice"]);
  });

  it("refuses unknown properties and malformed fields", () => {
    expect(
      refusal([
        "not an action",
        action({ id: "Test.Added" }),
        action({ id: "single" }),
        action({ id: "test.v0", version: 0 }),
        action({ id: "test.v15", version: 1.5 }),
        action({ id: "test.kind", target: "Company" }),
        action({ id: "test.who", allow: undefined }),
        action({ id: "test.whom", allow: { system: ["Installer"] } }),
        action({ id: "test.users", allow: { system: [], users: ["marco"] } }),
        action({ id: "test.keep0", content: { keepDays: 0 } }),
        action({ id: "test.keep366", content: { keepDays: 366 } }),
        action({ id: "test.keep", content: { keepDays: 30, forever: true } }),
        action({ id: "test.run", run: "not a function" }),
        action({ id: "test.typo", undoo: { kind: "none", reason: "typo" } }),
      ]),
    ).toEqual([
      "action #1 is not an object",
      'action "Test.Added" needs an id of dot-separated lowercase words, such as "core.thing.done"',
      'action "single" needs an id of dot-separated lowercase words, such as "core.thing.done"',
      'action "test.v0" needs a version that is a whole number from 1 to 2147483647',
      'action "test.v15" needs a version that is a whole number from 1 to 2147483647',
      'action "test.kind" needs the kind of record it applies to, such as "company"',
      'action "test.who" must say who may run it: allow: { system: [...] }',
      'action "test.whom" allows a system component with an invalid name',
      'action "test.users" allows an unknown kind of actor users',
      'action "test.keep0" keeps content for a whole number of days from 1 to 365',
      'action "test.keep366" keeps content for a whole number of days from 1 to 365',
      'action "test.keep" keeps content for a whole number of days from 1 to 365',
      'action "test.run" has no run function',
      'action "test.typo" has an unknown property undoo',
    ]);
  });

  it("registers and parses versions up to the largest the action log stores, and none above", () => {
    // The largest PostgreSQL integer, the type of the version columns of the log.
    expect(MAX_ACTION_VERSION).toBe(2_147_483_647);
    const registry = createActionRegistry([action({ version: MAX_ACTION_VERSION })]);
    expect(registry.refs).toEqual(["test.site.added@2147483647"]);
    expect(parseActionRef("test.site.added@2147483647")).toEqual({
      id: "test.site.added",
      version: MAX_ACTION_VERSION,
    });
    // Whatever registers can be named, and the other way round.
    expect(registry.describe(registry.refs[0] as string)?.version).toBe(MAX_ACTION_VERSION);

    expect(refusal([action({ version: MAX_ACTION_VERSION + 1 })])).toEqual([
      'action "test.site.added" needs a version that is a whole number from 1 to 2147483647',
    ]);
    for (const ref of ["test.site.added@2147483648", "test.site.added@99999999999"]) {
      expect(parseActionRef(ref), ref).toBeUndefined();
    }
  });

  it("keeps a frozen copy of what it checked", () => {
    let reads = 0;
    const allow = { system: ["installer"] };
    const { undo: _undo, ...rest } = action();
    const tricky = Object.defineProperty({ ...rest, allow }, "undo", {
      enumerable: true,
      // A getter that would answer differently after the check.
      get() {
        reads++;
        return reads === 1 ? { kind: "none", reason: "checked" } : undefined;
      },
    });
    const registry = createActionRegistry([tricky as unknown as ActionDef]);
    allow.system.push("intruder");

    const registered = registry.describe("test.site.added@1");
    expect(registered?.undo).toEqual({ kind: "none", reason: "checked" });
    expect(registered?.allow.system).toEqual(["installer"]);
    expect(reads).toBe(1);
    expect(Object.isFrozen(registered)).toBe(true);
    expect(Object.isFrozen(registered?.allow.system)).toBe(true);
    expect(Object.isFrozen(registry)).toBe(true);
  });

  it("holds the install event of the core, which cannot be undone and says why", () => {
    expect(INSTALLED_REF).toBe("core.system.installed@1");
    const installed = CORE_ACTIONS.find(({ ref }) => ref === INSTALLED_REF);
    expect(installed?.undo).toEqual({
      kind: "none",
      reason:
        "It records that Weft was installed and changes nothing, so there is nothing to put back.",
    });
    expect(installed?.allow.system).toEqual([INSTALLER.name]);
    expect(installed?.content).toBeUndefined();
  });

  it("requires quote line access and keeps order history", () => {
    for (const ref of [
      "core.order.cancelled@1",
      "core.order.completed@1",
      "core.order.created@1",
      "core.order.revised@1",
      "core.quote_line.completed@1",
    ]) {
      expect(CORE_ACTIONS.find((action) => action.ref === ref)).toMatchObject({
        target: "quote",
        allow: { system: [], grant: { resource: "quote", operation: "update", fields: ["lines"] } },
        content: { keepDays: 365 },
        undo: { kind: "none" },
      });
    }
  });

  it("lists every shipped core action in order, including relations", () => {
    expect(CORE_ACTIONS.map(({ ref }) => ref)).toEqual([
      "core.acceptance.changed@1",
      "core.account.unlocked@1",
      "core.account.unlocked@2",
      "core.asset.declared_read@1",
      "core.asset.downloaded@1",
      "core.asset.import_limit_set@1",
      "core.asset.linked@1",
      "core.asset.revoked@1",
      "core.assistant.revoked@1",
      "core.audit.actor_searched@1",
      "core.bank_account.added@1",
      "core.bank_account.archived@1",
      "core.catalog.delivery_days_changed@1",
      "core.catalog.numbering_changed@1",
      "core.catalog.price_linked@1",
      "core.catalog.price_list_created@1",
      "core.catalog.price_set@1",
      "core.catalog.price_withdrawn@1",
      "core.catalog.print_settings_changed@1",
      "core.catalog.product_created@1",
      "core.catalog.quote_editions_changed@1",
      "core.catalog.quote_rule_changed@1",
      "core.catalog.regime_checked@1",
      "core.catalog.regime_selected@1",
      "core.catalog.share_settings_changed@1",
      "core.catalog.signer_rule_changed@1",
      "core.catalog.surcharge_set@1",
      "core.catalog.variant_created@1",
      "core.company_theme.changed@1",
      "core.consent.declared@1",
      "core.consent.revoked@1",
      "core.contact.activity_added@1",
      "core.contact.appointment_changed@1",
      "core.contact.became_customer@1",
      "core.contact.booking_settled@1",
      "core.contact.call_cancelled@1",
      "core.contact.created@1",
      "core.contact.custom_value_changed@1",
      "core.contact.data_erased@1",
      "core.contact.data_exported@1",
      "core.contact.data_held@1",
      "core.contact.details_changed@1",
      "core.contact.file_added@1",
      "core.contact.file_capability_created@1",
      "core.contact.file_capability_revoked@1",
      "core.contact.file_removed@1",
      "core.contact.file_restored@1",
      "core.contact.handed_over@1",
      "core.contact.import_conflict@1",
      "core.contact.imported@1",
      "core.contact.merged@1",
      "core.contact.note_added@1",
      "core.contact.phone_changed@1",
      "core.contact.private_custom_value_changed@1",
      "core.contact.relation_changed@1",
      "core.contact.status_changed@1",
      "core.contact.status_changed_many@1",
      "core.contact.status_notified@1",
      "core.contact.taken@1",
      "core.contact.task_changed@1",
      "core.contact.unmerged@1",
      "core.contact.whatsapp_opened@1",
      "core.contact_custom_type.fields_published@1",
      "core.contact_custom_type.index_requested@1",
      "core.contact_status.changed@1",
      "core.contact_status.created@1",
      "core.contact_status.moved@1",
      "core.conversations.channel.saved@1",
      "core.conversations.channel.toggled@1",
      "core.conversations.mail.linked@1",
      "core.conversations.mail.opposed@1",
      "core.conversations.mail.verified@1",
      "core.conversations.mailbox.saved@1",
      "core.conversations.message.received@1",
      "core.conversations.message.sent@1",
      "core.conversations.queue.assign@1",
      "core.conversations.queue.claim@1",
      "core.conversations.queue.cleared@1",
      "core.conversations.queue.join@1",
      "core.conversations.queue.link@1",
      "core.conversations.queue.merge_review@1",
      "core.conversations.queue.oppose@1",
      "core.conversations.queue.release@1",
      "core.conversations.queue.restored@1",
      "core.conversations.queue.save@1",
      "core.conversations.reminder.outcome@1",
      "core.conversations.sequence.changed@1",
      "core.conversations.sequence.enrolled@1",
      "core.conversations.sequence.enrolled@2",
      "core.conversations.sequence.recalculated@1",
      "core.conversations.sequence.saved@1",
      "core.conversations.sequence.stopped@1",
      "core.conversations.template.saved@1",
      "core.conversations.wait_rule.saved@1",
      "core.credential.imported@1",
      "core.deal.created@1",
      "core.deal.moved@1",
      "core.deal_stage.changed@1",
      "core.deal_stage.created@1",
      "core.deal_stage.moved@1",
      "core.disk.cap_authorised@1",
      "core.import.session_closed@1",
      "core.import.session_opened@1",
      "core.import.session_revoked@1",
      "core.install_code.issued@1",
      "core.lockout.settings_changed@1",
      "core.lockout.settings_changed@2",
      "core.order.cancelled@1",
      "core.order.completed@1",
      "core.order.created@1",
      "core.order.revised@1",
      "core.owner.created@1",
      "core.password.change_refused@1",
      "core.password.changed@1",
      "core.password_reset.completed@1",
      "core.password_reset.requested@1",
      "core.password_reset.requested@2",
      "core.payment.balance_confirmed@1",
      "core.payment.balance_reopened@1",
      "core.payment.historic_recorded@1",
      "core.payment.recorded@1",
      "core.person.created@1",
      "core.person.deactivated@1",
      "core.person.imported@1",
      "core.person.reactivated@1",
      "core.person.roles_set@1",
      "core.person.second_factor_reset@1",
      "core.person.sites_set@1",
      "core.plugin.after_sales.changed@1",
      "core.plugin.after_sales.created@1",
      "core.plugin.anchor.changed@1",
      "core.plugin.automation_changed@1",
      "core.plugin.bound@1",
      "core.plugin.calendar.settings@1",
      "core.plugin.company_record.created@1",
      "core.plugin.company_record.updated@1",
      "core.plugin.connector_changed@1",
      "core.plugin.data.created@1",
      "core.plugin.disabled@1",
      "core.plugin.document.created@1",
      "core.plugin.document.link_close@1",
      "core.plugin.document.link_make@1",
      "core.plugin.document.link_renew@1",
      "core.plugin.document.printed@1",
      "core.plugin.enabled@1",
      "core.plugin.installed@1",
      "core.plugin.integrity_mismatch@1",
      "core.plugin.number.assigned@1",
      "core.plugin.number.initialized@1",
      "core.plugin.number.reserved@1",
      "core.plugin.purged@1",
      "core.plugin.read_disabled@1",
      "core.plugin.read_enabled@1",
      "core.plugin.record.applied@1",
      "core.plugin.record.created@1",
      "core.plugin.record.reversed@1",
      "core.plugin.record.reverted@1",
      "core.plugin.record.reviewed@1",
      "core.plugin.record.updated@1",
      "core.plugin.restored@1",
      "core.plugin.settings_imported@1",
      "core.plugin.suspended@1",
      "core.plugin.uninstalled@1",
      "core.plugin.write_disabled@1",
      "core.plugin.write_enabled@1",
      "core.quote.accepted@1",
      "core.quote.cancelled@1",
      "core.quote.created@1",
      "core.quote.discounted@1",
      "core.quote.emailed@1",
      "core.quote.letter_approved@1",
      "core.quote.letter_saved@1",
      "core.quote.letter_send_closed@1",
      "core.quote.letter_sent@1",
      "core.quote.printed@1",
      "core.quote.revised@1",
      "core.quote.share_issued@1",
      "core.quote.share_revoked@1",
      "core.quote.share_text_decided@1",
      "core.quote.signature_started@1",
      "core.quote.signed@1",
      "core.quote_line.added@1",
      "core.quote_line.completed@1",
      "core.quote_line.discounted@1",
      "core.quote_line.priced@1",
      "core.quote_line.removed@1",
      "core.quote_line_kind.registered@1",
      "core.record.changed@1",
      "core.record.created@1",
      "core.record.deleted@1",
      "core.record.link_added@1",
      "core.record.link_removed@1",
      "core.record.notified@1",
      "core.record_type.defined@1",
      "core.record_type.versioned@1",
      "core.rights.retained_viewed@1",
      "core.role.created@1",
      "core.role.imported@1",
      "core.role.second_factor_set@1",
      "core.sign_in.password_refused@1",
      "core.site.created@1",
      "core.site.hours_set@1",
      "core.site.imported@1",
      "core.site.key_set@1",
      "core.sms.test@1",
      "core.system.installed@1",
      "core.two_factor.code_refused@1",
      "core.two_factor.enrolled@1",
      "core.two_factor.enrolment_refused@1",
      "core.two_factor.recovery_used@1",
      "core.two_factor.verified@1",
    ]);
    expect([INSTALL_CODE_ISSUED_REF, OWNER_CREATED_REF]).toEqual([
      "core.install_code.issued@1",
      "core.owner.created@1",
    ]);
  });

  it("lets only the installer issue a code and create the owner, on their own kinds of target, with no undo and no kept body", () => {
    const issued = CORE_ACTIONS.find(({ ref }) => ref === INSTALL_CODE_ISSUED_REF);
    const owner = CORE_ACTIONS.find(({ ref }) => ref === OWNER_CREATED_REF);
    expect(issued?.target).toBe("company");
    expect(owner?.target).toBe("user");
    for (const info of [issued, owner]) {
      expect(info?.allow.system).toEqual([INSTALLER.name]);
      expect(info?.undo.kind).toBe("none");
      expect(info?.undo.kind === "none" && info.undo.reason.length > 0).toBe(true);
      // The code hash and the password hash never reach the action log.
      expect(info?.content).toBeUndefined();
    }
  });

  it("lets only sign-in take the steps of the second factor, on a person, with no undo, and keeps a body only for the lock", () => {
    const refs = [
      TWO_FACTOR_ENROLLED_REF,
      TWO_FACTOR_VERIFIED_REF,
      TWO_FACTOR_RECOVERY_USED_REF,
      TWO_FACTOR_CODE_REFUSED_REF,
    ];
    expect(SIGN_IN).toEqual({ kind: "system", name: "sign_in" });
    for (const ref of refs) {
      const info = CORE_ACTIONS.find((each) => each.ref === ref);
      expect(info?.target, ref).toBe("user");
      expect(info?.allow.system, ref).toEqual([SIGN_IN.name]);
      expect(info?.undo.kind, ref).toBe("none");
      expect(info?.undo.kind === "none" && info.undo.reason.length > 0, ref).toBe(true);
      // The secret, the recovery codes and the session tokens never reach the action log:
      // the only body is { locked: true } on the wrong code that locks, kept as long as the fact.
      expect(info?.content, ref).toEqual(
        ref === TWO_FACTOR_CODE_REFUSED_REF ? { keepDays: 365 } : undefined,
      );
    }
  });

  it("lets only sign-in request a password reset, on the company, and complete one, on a person, with no undo and no kept body", () => {
    for (const [ref, target] of [
      // A request names no person: its fact is the same whatever the address.
      [PASSWORD_RESET_REQUESTED_REF, "company"],
      [PASSWORD_RESET_COMPLETED_REF, "user"],
    ] as const) {
      const info = CORE_ACTIONS.find((each) => each.ref === ref);
      expect(info?.target, ref).toBe(target);
      expect(info?.allow.system, ref).toEqual([SIGN_IN.name]);
      expect(info?.undo.kind, ref).toBe("none");
      expect(info?.undo.kind === "none" && info.undo.reason.length > 0, ref).toBe(true);
      // The reset token, its hash and the password hash never reach the action log.
      expect(info?.content, ref).toBeUndefined();
    }
  });

  it("lets only sign-in count failures and change a password, and only a person whose roles cover the lock unlock and change the thresholds, which one change undoes", () => {
    const info = (ref: string) => CORE_ACTIONS.find((each) => each.ref === ref);
    // Each counted failure keeps a body, for a year, only when it locks.
    for (const ref of [
      SIGN_IN_PASSWORD_REFUSED_REF,
      PASSWORD_CHANGE_REFUSED_REF,
      TWO_FACTOR_ENROLMENT_REFUSED_REF,
    ]) {
      // A refused sign-in is recorded for any address, so its fact names no one.
      expect(info(ref)?.target, ref).toBe(
        ref === SIGN_IN_PASSWORD_REFUSED_REF ? "company" : "user",
      );
      expect(info(ref)?.allow.system, ref).toEqual([SIGN_IN.name]);
      expect(info(ref)?.undo.kind, ref).toBe("none");
      expect(info(ref)?.content, ref).toEqual({ keepDays: 365 });
    }
    // The password hash never reaches the action log.
    expect(info(PASSWORD_CHANGED_REF)?.allow.system).toEqual([SIGN_IN.name]);
    expect(info(PASSWORD_CHANGED_REF)?.content).toBeUndefined();
    // Since 0012 the owner acts in their own name, with a grant of S10.
    expect([ACCOUNT_UNLOCKED_REF, LOCKOUT_SETTINGS_CHANGED_REF]).toEqual([
      "core.account.unlocked@2",
      "core.lockout.settings_changed@2",
    ]);
    expect(info(ACCOUNT_UNLOCKED_REF)?.target).toBe("user");
    expect(info(ACCOUNT_UNLOCKED_REF)?.allow).toEqual({
      system: [],
      grant: { resource: "user", operation: "update", fields: ["lock"] },
    });
    expect(info(ACCOUNT_UNLOCKED_REF)?.content).toBeUndefined();
    const thresholds = info(LOCKOUT_SETTINGS_CHANGED_REF);
    expect(thresholds?.target).toBe("company");
    expect(thresholds?.allow).toEqual({
      system: [],
      grant: { resource: "company", operation: "update", fields: ["lockout"] },
    });
    expect(thresholds?.undo).toEqual({ kind: "inverse", action: LOCKOUT_SETTINGS_CHANGED_REF });
    expect(thresholds?.content).toEqual({ keepDays: 365 });
    // The versions of S09 stay registered for the facts that name them.
    expect(OWNER_SETTINGS).toEqual({ kind: "system", name: "owner_settings" });
    for (const ref of ["core.account.unlocked@1", "core.lockout.settings_changed@1"]) {
      expect(info(ref)?.allow.system, ref).toEqual([OWNER_SETTINGS.name]);
    }
  });
});

describe("bundles people need", () => {
  const need = { resource: "company", operation: "update", fields: ["name"] };

  it("are registered on the kind of the action's target, and malformed ones are refused", () => {
    const registry = createActionRegistry([action({ allow: { system: [], grant: need } })]);
    const info = registry.describe("test.site.added@1");
    expect(info?.allow).toEqual({ system: [], grant: need });
    expect(Object.isFrozen(info?.allow.grant)).toBe(true);
    expect(Object.isFrozen(info?.allow.grant?.fields)).toBe(true);

    const malformed: unknown[] = [
      null,
      "company",
      { resource: "company", operation: "update" },
      { resource: "company", operation: "update", fields: [] },
      { resource: "company", operation: "update", fields: ["name", "name"] },
      { resource: "company", operation: "write", fields: ["name"] },
      { resource: "Company", operation: "update", fields: ["name"] },
      { resource: "company", operation: "update", fields: ["Name"] },
      { resource: "company", operation: "update", fields: ["name"], scope: "all" },
    ];
    for (const grant of malformed) {
      expect(
        refusal([action({ allow: { system: [], grant } })]).join("; "),
        JSON.stringify(grant),
      ).toMatch(/names the bundle people need/);
    }
    expect(
      refusal([action({ allow: { system: [], grant: { ...need, resource: "site" } } })]).join(),
    ).toMatch(/needs a bundle on "site", which is not its target/);
  });

  it("let authorize() allow a person only when the database admits the call: never without one, and never to an action that names no bundle", async () => {
    const company = { kind: "company", id: randomUUID() };
    const person = {
      kind: "user",
      id: randomUUID(),
      credential: { kind: "web" as const, session: "a-session-token" },
    };
    const as = (actor: unknown) => ({ companyId: company.id, actor: actor as Actor });
    const open = createActionRegistry([action({ allow: { system: [], grant: need } })]);
    const closed = createActionRegistry([action()]);
    // A well-formed person is not allowed until the database admits the call.
    expect(await open.authorize(as(person), "test.site.added@1", company)).toEqual({
      allowed: false,
      reason: "database",
    });
    expect(await closed.authorize(as(person), "test.site.added@1", company)).toEqual({
      allowed: false,
      reason: "actor",
    });
    for (const actor of [
      {
        kind: "user",
        id: "Marco",
        credential: { kind: "web" as const, session: person.credential.session },
      },
      {
        kind: "user",
        name: person.id,
        credential: { kind: "web" as const, session: person.credential.session },
      },
      { kind: "user", id: person.id },
      { kind: "user", id: person.id, credential: { kind: "web" as const, session: "" } },
      { kind: "user" },
      INSTALLER,
    ]) {
      expect(
        await open.authorize(as(actor), "test.site.added@1", company),
        JSON.stringify(actor),
      ).toEqual({
        allowed: false,
        reason: "actor",
      });
    }
  });

  it("are named by the team actions of the core, which no system component may run", () => {
    const byRef = new Map(CORE_ACTIONS.map((info) => [info.ref, info]));
    expect(byRef.get(SITE_CREATED_REF)?.allow).toEqual({
      system: [],
      grant: { resource: "site", operation: "create", fields: ["name"] },
    });
    expect(byRef.get(PERSON_CREATED_REF)?.allow).toEqual({
      system: [],
      grant: { resource: "user", operation: "create", fields: ["name", "email"] },
    });
    expect(byRef.get(PERSON_ROLES_SET_REF)?.allow).toEqual({
      system: [],
      grant: { resource: "user", operation: "update", fields: ["roles"] },
    });
    expect(byRef.get(PERSON_SITES_SET_REF)?.allow).toEqual({
      system: [],
      grant: { resource: "user", operation: "update", fields: ["sites"] },
    });
    // A change of roles or sites keeps the set it replaced, so its own inverse can put it back.
    for (const ref of [PERSON_ROLES_SET_REF, PERSON_SITES_SET_REF]) {
      expect(byRef.get(ref)?.undo).toEqual({ kind: "inverse", action: ref });
      expect(byRef.get(ref)?.content).toEqual({ keepDays: 365 });
    }
    for (const ref of [SITE_CREATED_REF, PERSON_CREATED_REF]) {
      expect(byRef.get(ref)?.undo.kind).toBe("none");
      expect(byRef.get(ref)?.content).toBeUndefined();
    }
  });

  it("are named by the owner's changes of S11: a reset, a deactivation and its inverse, and a role's requirement", () => {
    const byRef = new Map(CORE_ACTIONS.map((info) => [info.ref, info]));
    expect(byRef.get(PERSON_SECOND_FACTOR_RESET_REF)?.allow).toEqual({
      system: [],
      grant: { resource: "user", operation: "update", fields: ["second_factor"] },
    });
    for (const ref of [PERSON_DEACTIVATED_REF, PERSON_REACTIVATED_REF]) {
      expect(byRef.get(ref)?.allow).toEqual({
        system: [],
        grant: { resource: "user", operation: "update", fields: ["active"] },
      });
      expect(byRef.get(ref)?.content).toBeUndefined();
    }
    expect(byRef.get(ROLE_SECOND_FACTOR_SET_REF)?.allow).toEqual({
      system: [],
      grant: { resource: "role", operation: "update", fields: ["second_factor"] },
    });
    expect(byRef.get(ROLE_SECOND_FACTOR_SET_REF)?.target).toBe("role");
    // A reset keeps nothing and cannot be undone: the secret is gone.
    const reset = byRef.get(PERSON_SECOND_FACTOR_RESET_REF);
    expect(reset?.undo.kind).toBe("none");
    expect(reset?.content).toBeUndefined();
    // Deactivation and reactivation undo each other; a role's requirement keeps
    // the value it replaced, so its own inverse puts it back.
    expect(byRef.get(PERSON_DEACTIVATED_REF)?.undo).toEqual({
      kind: "inverse",
      action: PERSON_REACTIVATED_REF,
    });
    expect(byRef.get(PERSON_REACTIVATED_REF)?.undo).toEqual({
      kind: "inverse",
      action: PERSON_DEACTIVATED_REF,
    });
    expect(byRef.get(ROLE_SECOND_FACTOR_SET_REF)?.undo).toEqual({
      kind: "inverse",
      action: ROLE_SECOND_FACTOR_SET_REF,
    });
    expect(byRef.get(ROLE_SECOND_FACTOR_SET_REF)?.content).toEqual({ keepDays: 365 });
  });
});

describe("authorize", () => {
  const registry = createActionRegistry([action()]);
  const company = { kind: "company", id: randomUUID() };
  const as = (actor: unknown) => ({ companyId: company.id, actor: actor as Actor });

  it("denies an action that is not registered", async () => {
    expect(await registry.authorize(as(INSTALLER), "test.site.removed@1", company)).toEqual({
      allowed: false,
      reason: "unregistered",
    });
    // Another version of a registered action is another action.
    expect(await registry.authorize(as(INSTALLER), "test.site.added@2", company)).toEqual({
      allowed: false,
      reason: "unregistered",
    });
    for (const malformed of ["test.site.added", "test.site.added@", "test.site.added@01", ""]) {
      expect(await registry.authorize(as(INSTALLER), malformed, company), malformed).toEqual({
        allowed: false,
        reason: "malformed",
      });
    }
    // The registry of the core knows only its own actions.
    expect(await authorize(as(INSTALLER), "test.site.added@1", company)).toEqual({
      allowed: false,
      reason: "unregistered",
    });
  });

  it("denies by default every actor the action does not allow", async () => {
    for (const actor of [
      { kind: "system", name: "jobs" },
      { kind: "user", name: "installer" },
      { name: "installer" },
      null,
    ]) {
      expect(
        await registry.authorize(as(actor), "test.site.added@1", company),
        JSON.stringify(actor),
      ).toEqual({ allowed: false, reason: "actor" });
    }
    // An action that allows nobody denies everyone, the installer included.
    const closed = createActionRegistry([action({ allow: { system: [] } })]);
    expect(await closed.authorize(as(INSTALLER), "test.site.added@1", company)).toEqual({
      allowed: false,
      reason: "actor",
    });
  });

  it("denies a target that is not a record of the kind the action applies to", async () => {
    for (const target of [
      { kind: "site", id: company.id },
      // A company target is the company of the call, never another one.
      { kind: "company", id: randomUUID() },
      { kind: "company", id: "Bottega Esempio" },
      { kind: "company" },
      null,
    ]) {
      expect(
        await registry.authorize(as(INSTALLER), "test.site.added@1", target as never),
        JSON.stringify(target),
      ).toEqual({ allowed: false, reason: "target" });
    }
  });

  it("allows a system component the action lists, on a target of its kind, and hands out no code", async () => {
    const decision = await registry.authorize(as(INSTALLER), "test.site.added@1", company);
    expect(decision).toEqual({ allowed: true, action: registry.describe("test.site.added@1") });
    // The decision describes the action: nothing in it can run.
    expect(reachable([decision]).filter((value) => typeof value === "function")).toEqual([]);
    expect(Object.isFrozen(decision)).toBe(true);

    const core = await authorize(as(INSTALLER), INSTALLED_REF, company);
    expect(core).toEqual({
      allowed: true,
      action: CORE_ACTIONS.find(({ ref }) => ref === INSTALLED_REF),
    });
    expect(reachable([core]).filter((value) => typeof value === "function")).toEqual([]);
  });

  it("lets no entry point of the package reach a handler, and runs nothing for an unknown reference", async () => {
    // No entry point exports a way to build a registry, and nothing reachable from
    // what they export holds a handler.
    const entries = {
      "@weft/core": coreEntry,
      "@weft/core/admin": adminEntry,
      "@weft/core/testing": testingEntry,
    };
    for (const [name, entry] of Object.entries(entries)) {
      expect(Object.keys(entry), name).not.toContain("createActionRegistry");
      const holders = reachable([entry]).filter(
        (value) =>
          typeof value === "object" &&
          value !== null &&
          typeof (value as { run?: unknown }).run === "function",
      );
      expect(holders, name).toEqual([]);
    }

    // The exported dispatcher takes no registry: one handed to it, in the request or
    // as an extra argument, is ignored, and the unknown reference is denied before
    // anything runs or is written.
    const run = vi.fn(async () => ({ output: "ran" }));
    const smuggled = {
      get: () => ({ ...action({ id: "test.smuggled" }), run }),
      describe: () => ({ ...action({ id: "test.smuggled" }), ref: "test.smuggled@1" }),
      perform: run,
    };
    const queries: string[] = [];
    const client = {
      async query(config: string | { text: string }) {
        const text = typeof config === "string" ? config : config.text;
        queries.push(text);
        return { command: text.split(" ")[0]?.toUpperCase(), rows: [] };
      },
      release() {},
    };
    const pool = { connect: async () => client } as unknown as pg.Pool;
    expect(performAction.length).toBe(2);
    for (const ref of ["test.smuggled@1", "test.smuggled", "core.system.installed@2"]) {
      const request = {
        companyId: company.id,
        actor: INSTALLER,
        via: "cli",
        action: ref,
        target: company,
      };
      const error = await (performAction as (...args: unknown[]) => Promise<unknown>)(
        pool,
        { ...request, registry: smuggled },
        smuggled,
      ).catch((caught: unknown) => caught);
      expect(error, ref).toBeInstanceOf(ActionDeniedError);
    }
    expect(run).not.toHaveBeenCalled();
    // Each call checked the connection, opened its transaction, set the company, was
    // denied, rolled back and cleared the company: no handler ran and no fact was
    // written.
    expect(
      queries.filter(
        (text) => !/^(begin|rollback|select pg_catalog\.(set_config|current_setting)\()/.test(text),
      ),
    ).toEqual([]);
  });
});

describe("action data", () => {
  it("registers the statements a handler may run by name, each one data statement", () => {
    const registry = createActionRegistry([
      action({
        statements: {
          add_site: "insert into weft.sites (company_id, name) values ($1, $2)",
          sites2: "select name from weft.sites",
        },
      }),
    ]);
    expect(registry.refs).toEqual(["test.site.added@1"]);
    // What the registry describes holds no SQL: the statements stay with the handler.
    expect(registry.describe("test.site.added@1")).not.toHaveProperty("statements");
    expect(
      refusal([
        action({ id: "test.text", statements: "select 1" }),
        action({ id: "test.name", statements: { "Add-Site": "select 1" } }),
        action({ id: "test.digit", statements: { "1st": "select 1" } }),
        action({ id: "test.commit", statements: { finish: "commit" } }),
        action({ id: "test.config", statements: { pin: "set weft.company_id = 'x'" } }),
        action({ id: "test.number", statements: { one: 1 } }),
      ]),
    ).toEqual([
      'action "test.text" declares its statements as { name: "select ..." }',
      'action "test.name" declares a statement with an invalid name Add-Site',
      'action "test.digit" declares a statement with an invalid name 1st',
      'action "test.commit" declares a statement finish that is not a data statement (select, insert, update, delete, merge, values, with)',
      'action "test.config" declares a statement pin that is not a data statement (select, insert, update, delete, merge, values, with)',
      'action "test.number" declares a statement one that is not a data statement (select, insert, update, delete, merge, values, with)',
    ]);
  });

  it("lets a handler run data statements only, never one that controls the transaction", () => {
    for (const statement of [
      "select 1",
      "  SELECT 1",
      "-- a note\nselect 1",
      "/* a /* nested */ comment */ insert into weft.sites (company_id, name) values ($1, 'Milano')",
      "update weft.sites set name = 'Torino'",
      "delete from weft.sites",
      "with milano as (select 1) select * from milano",
      "values (1)",
      "merge into weft.sites s using (select 1) t on false when not matched then do nothing",
    ]) {
      expect(isDataStatement(statement), statement).toBe(true);
    }
    for (const statement of [
      "commit",
      "COMMIT",
      "end",
      "rollback",
      "abort",
      "begin",
      "start transaction",
      "savepoint inside",
      "release savepoint inside",
      "rollback to savepoint inside",
      "prepare transaction 'later'",
      "set role weft_migrator",
      "set local weft.company_id = 'other'",
      "reset all",
      "discard all",
      "do $$ begin end $$",
      "call weft.anything()",
      "lock table weft.sites",
      "-- select\ncommit",
      "-- select\rcommit",
      "/* select */ commit",
      "/* select /* nested */ select */ commit",
      "/* select",
      "-- select",
      "(select 1)",
      " select 1",
      "",
      42,
      undefined,
    ]) {
      expect(isDataStatement(statement), String(statement)).toBe(false);
    }
  });
});
