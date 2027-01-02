// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { automationTrigger, validAutomationChange } from "../src/automation/engine.ts";
import { catalogue } from "../src/tools/catalogue.ts";

it("recognizes the supported events, five minute ticks and explicit UTC times", () => {
  expect(automationTrigger("core.contact.status_changed@1")).toBe("status");
  expect(automationTrigger("core.record.saved@1")).toBe("recordSaved");
  expect(automationTrigger("every5m")).toBe("interval");
  for (const clock of ["00:00Z", "01:30Z", "23:59Z"])
    expect(automationTrigger(clock)).toBe("daily");
  for (const invalid of [
    "core.contact.imported@1",
    "core.contact.status_changed@2",
    "01:30",
    "01:30+02:00",
    "24:00Z",
    "23:60Z",
    "* * * * *",
  ])
    expect(automationTrigger(invalid)).toBeNull();
});

it("requires the current revision to pause, and a person to reactivate", () => {
  const id = randomUUID(),
    revision = randomUUID();
  expect(validAutomationChange({ op: "pause", id, revision })).toBe(true);
  expect(validAutomationChange({ op: "pause", id, revision: "" })).toBe(false);
  expect(validAutomationChange({ op: "assign", id, revision, author: "system" })).toBe(false);
  expect(validAutomationChange({ op: "assign", id, revision, author: randomUUID() })).toBe(true);
  expect(catalogue.some((tool) => tool.name.includes("automation"))).toBe(false);
});

it("accepts only a manual task on the native status trigger", () => {
  const definition = {
    name: "Review",
    contactId: randomUUID(),
    trigger: "core.contact.status_changed@1",
    action: "core.contact.activity_added@1",
    plugin: null,
    resource: "activities",
    label: "Check the change",
    value: { kind: "task", assignee: randomUUID(), localTime: "2030-07-12T10:15" },
  } as const;
  const create = { op: "create", definition } as const;
  expect(validAutomationChange(create)).toBe(true);
  expect(validAutomationChange({ ...create, pluginRevision: randomUUID() })).toBe(false);
  for (const patch of [
    { assignee: "" },
    { localTime: "2030-02-29T10:15" },
    { extra: "unsupported" },
  ]) {
    expect(
      validAutomationChange({
        ...create,
        definition: { ...definition, value: { ...definition.value, ...patch } },
      }),
    ).toBe(false);
  }
});

it("accepts only a scoped record notice and never a contact or plugin binding for that event", () => {
  const value = {
    typeId: randomUUID(),
    versionId: randomUUID(),
    siteId: randomUUID(),
    recipient: randomUUID(),
  };
  const definition = {
    name: "Record",
    label: "Notice",
    contactId: null,
    plugin: null,
    trigger: "core.record.saved@1",
    action: "core.record.notified@1",
    resource: "notifications",
    value,
  } as const;
  const change = { op: "create", definition } as const;
  expect(validAutomationChange(change)).toBe(true);
  expect(validAutomationChange({ ...change, pluginRevision: randomUUID() })).toBe(false);
  for (const patch of [
    { contactId: randomUUID() },
    { plugin: "com.example.test", contactId: randomUUID() },
    { resource: "activities" },
    { action: "core.contact.status_notified@1" },
    { value: { ...value, siteId: "" } },
    { value: { ...value, typeId: null } },
    { value: { ...value, versionId: 1 } },
    { value: { ...value, text: "Hidden" } },
  ])
    expect(
      validAutomationChange({
        ...change,
        definition: { ...definition, ...patch } as typeof definition,
      }),
    ).toBe(false);
});
