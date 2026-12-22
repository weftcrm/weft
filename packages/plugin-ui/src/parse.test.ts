// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";
import { type Block, parseBlock } from "./index";

const button = { component: "button", label: "contacts.add", variant: "primary", submit: true };
const list = {
  component: "list",
  label: "contacts.list",
  items: [
    { id: "c1", title: "Anna Bianchi", detail: "Milano" },
    { id: "c2", title: "Paolo Bianchi" },
  ],
  empty: "contacts.empty",
};
const textField = {
  component: "field",
  input: "text",
  name: "display_name",
  label: "settings.name",
  hint: "settings.nameHint",
  required: true,
  value: "Marco",
};
const choiceField = {
  component: "field",
  input: "choice",
  name: "locale",
  label: "settings.language.label",
  options: [
    { value: "en", label: "settings.language.en" },
    { value: "it", label: "settings.language.it" },
  ],
  value: "it",
};

function errorsOf(input: unknown): readonly string[] {
  const result = parseBlock(input);
  if (result.ok) throw new Error("expected the block to be refused");
  return result.errors;
}

describe("parseBlock", () => {
  it.each([
    ["a button", button],
    ["a list", list],
    ["an empty list", { ...list, items: [] }],
    ["a text field", textField],
    ["a choice field", choiceField],
    ["a minimal button", { component: "button", label: "contacts.add" }],
    ["a minimal text field", { component: "field", input: "text", name: "q", label: "search.q" }],
  ])("accepts %s and returns an equal copy", (_, input) => {
    const result = parseBlock(input);
    expect(result).toEqual({ ok: true, block: input });
    if (result.ok) expect(result.block).not.toBe(input);
  });

  it("accepts blocks parsed from JSON, as a plugin sends them", () => {
    const fromJson: unknown = JSON.parse(JSON.stringify(choiceField));
    expect(parseBlock(fromJson).ok).toBe(true);
  });

  it("refuses an unknown component", () => {
    expect(errorsOf({ component: "iframe", label: "x.y" })).toEqual([
      "block.component: must be one of button, list, field, model",
    ]);
    expect(errorsOf({ label: "x.y" })).toEqual([
      "block.component: must be one of button, list, field, model",
    ]);
  });

  it("refuses anything that is not a plain object", () => {
    for (const input of [null, undefined, "button", 1, [button], new Date()]) {
      expect(errorsOf(input)).toEqual(["block: must be an object"]);
    }
  });

  it("refuses unknown properties, so a block cannot carry styles, scripts or handlers", () => {
    expect(errorsOf({ ...button, style: "color: red", onClick: "alert(1)" })).toEqual([
      "block.style: unknown property",
      "block.onClick: unknown property",
    ]);
    expect(errorsOf({ ...list, items: [{ id: "c1", title: "Anna", html: "<b>" }] })).toEqual([
      "block.items[0].html: unknown property",
    ]);
    expect(errorsOf({ ...textField, options: choiceField.options })).toEqual([
      "block.options: unknown property",
    ]);
    expect(errorsOf(JSON.parse('{"component":"button","label":"a.b","__proto__":{}}'))).toEqual([
      "block.__proto__: unknown property",
    ]);
    expect(errorsOf({ ...button, [Symbol("x")]: 1 })).toEqual([
      "block.Symbol(x): unknown property",
    ]);
  });

  it("refuses accessors without calling them", () => {
    let calls = 0;
    const sneaky = {
      component: "button",
      get label() {
        calls++;
        return "contacts.add";
      },
    };
    expect(errorsOf(sneaky)).toEqual([
      "block.label: must be a plain value, not an accessor",
      'block.label: must be a translation key such as "contacts.empty"',
    ]);
    expect(calls).toBe(0);
  });

  it("refuses accessor entries in a list's items without calling them", () => {
    let calls = 0;
    const items = [{ id: "c1", title: "Anna" }];
    Object.defineProperty(items, 1, {
      enumerable: true,
      get() {
        calls++;
        return { id: "c2", title: "Paolo" };
      },
    });
    expect(errorsOf({ ...list, items })).toEqual([
      "block.items[1]: must be a plain value, not an accessor",
      "block.items[1]: must be an object",
    ]);
    expect(calls).toBe(0);
  });

  it("refuses accessor entries in a choice's options without calling them", () => {
    let calls = 0;
    const options = [{ value: "en", label: "settings.language.en" }];
    Object.defineProperty(options, 1, {
      enumerable: true,
      get() {
        calls++;
        return { value: "it", label: "settings.language.it" };
      },
    });
    expect(errorsOf({ ...choiceField, options, value: "en" })).toEqual([
      "block.options[1]: must be a plain value, not an accessor",
      "block.options[1]: must be an object",
    ]);
    expect(calls).toBe(0);
  });

  it("refuses extra properties on the items and options arrays", () => {
    const items: unknown[] = [{ id: "c1", title: "Anna" }];
    Object.assign(items, { style: "color: red" });
    let calls = 0;
    Object.defineProperty(items, "extra", {
      get() {
        calls++;
        return 1;
      },
    });
    expect(errorsOf({ ...list, items })).toEqual([
      "block.items.style: unknown property",
      "block.items.extra: unknown property",
    ]);
    expect(calls).toBe(0);

    const options: unknown[] = [...choiceField.options];
    Object.assign(options, { [Symbol("x")]: 1 });
    expect(errorsOf({ ...choiceField, options })).toEqual([
      "block.options.Symbol(x): unknown property",
    ]);
  });

  it("refuses arrays with empty slots without visiting them, however long", () => {
    const sparse: unknown[] = [];
    sparse.length = 2 ** 32 - 1;
    const started = Date.now();
    expect(errorsOf({ ...list, items: sparse })).toEqual([
      "block.items: must not have empty slots",
    ]);
    const holed: unknown[] = [...choiceField.options];
    delete holed[0];
    expect(errorsOf({ ...choiceField, options: holed })).toEqual([
      "block.options: must not have empty slots",
      "block.value: must be the value of one of the options",
    ]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("refuses array-like values that are not plain arrays", () => {
    class Rows extends Array {}
    const rows = Rows.from([{ id: "c1", title: "Anna" }]);
    expect(errorsOf({ ...list, items: rows })).toEqual(["block.items: must be a list"]);
    expect(errorsOf({ ...list, items: { 0: { id: "c1", title: "Anna" }, length: 1 } })).toEqual([
      "block.items: must be a list",
    ]);
    expect(errorsOf({ ...choiceField, options: Rows.from(choiceField.options) })).toEqual([
      "block.options: must be a list with at least one option",
      "block.value: must be the value of one of the options",
    ]);
  });

  it("refuses texts that are not translation keys where a key is expected", () => {
    for (const label of ["", "Add contact", "contacts..add", ".add", "Contacts.add", 3]) {
      expect(errorsOf({ ...button, label })).toEqual([
        'block.label: must be a translation key such as "contacts.empty"',
      ]);
    }
  });

  it("checks the button variant and submit flag", () => {
    expect(errorsOf({ ...button, variant: "danger", submit: "yes" })).toEqual([
      'block.variant: must be "primary" or "secondary"',
      "block.submit: must be a boolean",
    ]);
  });

  it("checks list items: objects with a unique id and a title", () => {
    expect(
      errorsOf({
        ...list,
        items: [
          { id: "c1", title: "Anna" },
          "Paolo",
          { id: "c1", title: "" },
          { id: 2, detail: 3 },
        ],
      }),
    ).toEqual([
      "block.items[1]: must be an object",
      "block.items[2].title: must be a non-empty text",
      "block.items[2].id: repeats an earlier item's id",
      "block.items[3].id: must be a non-empty text",
      "block.items[3].title: must be a non-empty text",
      "block.items[3].detail: must be a text",
    ]);
    expect(errorsOf({ ...list, items: "none" })).toEqual(["block.items: must be a list"]);
    expect(errorsOf({ component: "list", label: "contacts.list", items: [] })).toEqual([
      'block.empty: must be a translation key such as "contacts.empty"',
    ]);
  });

  it("checks the field input, name and flags", () => {
    expect(errorsOf({ ...textField, input: "password" })).toEqual([
      'block.input: must be "text" or "choice"',
    ]);
    expect(errorsOf({ ...textField, name: "Display-Name", required: 1, value: 7 })).toEqual([
      "block.name: must be a lower-case letter followed by lower-case letters, digits or _",
      "block.required: must be a boolean",
      "block.value: must be a text",
    ]);
    expect(errorsOf({ ...textField, hint: "not a key" })).toEqual([
      'block.hint: must be a translation key such as "contacts.empty"',
    ]);
  });

  it("checks choice options: at least one, unique values, and a starting value among them", () => {
    expect(errorsOf({ ...choiceField, options: [] })).toEqual([
      "block.options: must be a list with at least one option",
      "block.value: must be the value of one of the options",
    ]);
    expect(
      errorsOf({
        ...choiceField,
        options: [
          { value: "en", label: "settings.language.en" },
          { value: "en", label: "settings.language.it" },
          { value: "", label: "Italiano", lang: "it" },
          null,
        ],
        value: "it",
      }),
    ).toEqual([
      "block.options[1].value: repeats an earlier option's value",
      "block.options[2].lang: unknown property",
      "block.options[2].value: must be a non-empty text",
      'block.options[2].label: must be a translation key such as "contacts.empty"',
      "block.options[3]: must be an object",
      "block.value: must be the value of one of the options",
    ]);
  });

  it("types keys, so a typed catalog catches a missing key at compile time", () => {
    type Key = "contacts.list" | "contacts.empty";
    const typed: Block<Key> = {
      component: "list",
      label: "contacts.list",
      items: [],
      empty: "contacts.empty",
    };
    const missing = "contacts.missing";
    // @ts-expect-error "contacts.missing" is not a Key.
    const wrong: Block<Key> = { ...typed, label: missing };
    expect(parseBlock(typed).ok && parseBlock(wrong).ok).toBe(true);
  });

  it("associates typed plugin actions with buttons and refuses HTML or core actions", () => {
    type Key = "shelf.save" | "shelf.ping";
    type Action = "bottega.shelf.save@1" | "bottega.shelf.ping@2";
    const saveButton: Block<Key, Action> = {
      component: "button",
      label: "shelf.save",
      variant: "primary",
      submit: true,
      action: "bottega.shelf.save@1",
    };
    const pingButton: Block<Key, Action> = {
      component: "button",
      label: "shelf.ping",
      action: "bottega.shelf.ping@2",
    };
    // @ts-expect-error "bottega.shelf.other@1" is not an Action.
    const wrongAction: Block<Key, Action> = { ...saveButton, action: "bottega.shelf.other@1" };
    expect(parseBlock(saveButton)).toEqual({ ok: true, block: saveButton });
    expect(parseBlock(pingButton)).toEqual({ ok: true, block: pingButton });
    expect(parseBlock(wrongAction).ok).toBe(true);

    for (const badAction of [
      "",
      "bottega.shelf.save",
      "bottega.shelf.save@0",
      "core.contact.read@1",
      "<script>alert(1)</script>",
      "javascript:alert(1)",
      42,
    ]) {
      expect(errorsOf({ ...button, action: badAction })).toEqual([
        'block.action: must be a plugin action reference such as "plugin.record.save@1"',
      ]);
    }

    for (const htmlComponent of ["html", "script", "iframe"]) {
      expect(errorsOf({ component: htmlComponent, label: "shelf.save" })).toEqual([
        "block.component: must be one of button, list, field, model",
      ]);
    }
    expect(
      errorsOf({
        ...saveButton,
        html: "<b>save</b>",
        dangerouslySetInnerHTML: { __html: "<img src=x>" },
        onSubmit: "alert(1)",
      }),
    ).toEqual([
      "block.html: unknown property",
      "block.dangerouslySetInnerHTML: unknown property",
      "block.onSubmit: unknown property",
    ]);
  });

  it("accepts declarative 3D model blocks and refuses unsupported formats or extra properties", () => {
    const model = {
      component: "model" as const,
      label: "shelf.model.title",
      description: "shelf.model.description",
      empty: "shelf.model.empty",
      format: "obj" as const,
    };
    expect(parseBlock(model)).toEqual({ ok: true, block: model });

    const withAsset = {
      ...model,
      format: "glb" as const,
      assetId: "01950000-0000-7000-8000-000000000001",
    };
    expect(parseBlock(withAsset)).toEqual({ ok: true, block: withAsset });

    expect(errorsOf({ ...model, format: "fbx" })).toEqual([
      "block.format: must be one of glb, obj, ply, stl",
    ]);
    expect(errorsOf({ ...model, assetId: "not-a-uuid" })).toEqual([
      "block.assetId: must be a lowercase UUID",
    ]);
    expect(errorsOf({ ...model, assetId: "01950000-0000-7000-8000-00000000000A" })).toEqual([
      "block.assetId: must be a lowercase UUID",
    ]);
    expect(errorsOf({ ...model, src: "https://example.com/a.glb", script: "alert(1)" })).toEqual([
      "block.src: unknown property",
      "block.script: unknown property",
    ]);
  });
});
