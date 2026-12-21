// SPDX-License-Identifier: AGPL-3.0-only
// How the core draws each plugin-ui building block.
import { MODEL_FORMATS as CORE_MODEL_FORMATS, MODEL_LIMITS as CORE_MODEL_LIMITS } from "@weft/core";
import {
  type Block,
  type PluginActionRef,
  MODEL_FORMATS as UI_MODEL_FORMATS,
  MODEL_LIMITS as UI_MODEL_LIMITS,
} from "@weft/plugin-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type MessageKey, translator } from "../i18n/translate";
import { Blocks, BlockView, hasInteractiveAction, InteractiveBlocks } from "../ui/blocks";

const t = translator("it");
const draw = (block: Block<MessageKey>) => renderToStaticMarkup(<BlockView block={block} t={t} />);
/** The element id React generated for the field in `html`. */
const idOf = (html: string) => {
  const id = /<label class="field__label" for="([^"]+)">/.exec(html)?.[1];
  if (id === undefined) throw new Error("no field label in the markup");
  return id;
};
const language: Block<MessageKey> = {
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

describe("building blocks drawn by the core", () => {
  it("draws a button, secondary unless primary, submitting only when asked", () => {
    expect(draw({ component: "button", label: "settings.language.save" })).toBe(
      '<button type="button" class="button button--secondary">Salva</button>',
    );
    expect(
      draw({
        component: "button",
        label: "settings.language.save",
        variant: "primary",
        submit: true,
      }),
    ).toBe('<button type="submit" class="button button--primary">Salva</button>');
  });

  it("draws a list's rows as data, and its empty text when it has none", () => {
    const list: Block<MessageKey> = {
      component: "list",
      label: "contacts.list",
      items: [
        { id: "anna", title: "Anna Bianchi", detail: "Milano" },
        { id: "paolo", title: "Paolo <Bianchi>" },
      ],
      empty: "contacts.empty",
    };
    expect(draw(list)).toBe(
      '<ul class="list" aria-label="Contatti">' +
        '<li class="list__item"><span class="list__title">Anna Bianchi</span><span class="list__detail">Milano</span></li>' +
        '<li class="list__item"><span class="list__title">Paolo &lt;Bianchi&gt;</span></li>' +
        "</ul>",
    );
    expect(draw({ ...list, items: [] })).toBe(
      '<p class="list list--empty">Ancora nessun contatto.</p>',
    );
  });

  it("draws a text field with its label, hint and starting value", () => {
    const html = draw({
      component: "field",
      input: "text",
      name: "display_name",
      label: "settings.language.label",
      hint: "settings.language.hint",
      required: true,
      value: "Marco",
    });
    const id = idOf(html);
    expect(html).toBe(
      `<div class="field"><label class="field__label" for="${id}">Lingua dell&#x27;interfaccia</label>` +
        `<input id="${id}" class="field__input" required="" aria-describedby="${id}hint" type="text" name="display_name" value="Marco"/>` +
        `<p class="field__hint" id="${id}hint">Weft ricorda questa scelta in questo browser.</p></div>`,
    );
  });

  it("draws a choice field with its options and the starting choice selected", () => {
    const html = draw(language);
    const id = idOf(html);
    expect(html).toBe(
      `<div class="field"><label class="field__label" for="${id}">Lingua dell&#x27;interfaccia</label>` +
        `<select id="${id}" name="locale" class="field__input">` +
        '<option value="en">English</option><option value="it" selected="">Italiano</option>' +
        "</select></div>",
    );
  });

  it("gives fields that share a form name their own ids, so each label and hint finds its field", () => {
    const withHint: Block<MessageKey> = { ...language, hint: "settings.language.hint" };
    const html = renderToStaticMarkup(
      <>
        <form>
          <Blocks t={t} blocks={[withHint]} />
        </form>
        <form>
          <Blocks t={t} blocks={[withHint]} />
        </form>
      </>,
    );
    const fields = [
      ...html.matchAll(
        /for="([^"]+)">[^<]*<\/label><select id="([^"]+)" name="locale"[^>]*aria-describedby="([^"]+)"[\s\S]*?<p class="field__hint" id="([^"]+)"/g,
      ),
    ].map(([, label, control, describedBy, hint]) => ({ label, control, describedBy, hint }));
    expect(fields).toHaveLength(2);
    for (const field of fields) {
      expect(field.control).toBe(field.label);
      expect(field.hint).toBe(field.describedBy);
    }
    const ids = fields.flatMap((field) => [field.control, field.hint]);
    expect(new Set(ids).size).toBe(4);
  });

  it("draws blocks in order", () => {
    const html = renderToStaticMarkup(
      <Blocks
        t={t}
        blocks={[
          { component: "button", label: "nav.contacts" },
          { component: "button", label: "nav.agenda" },
        ]}
      />,
    );
    expect(html.indexOf("Contatti")).toBeLessThan(html.indexOf("Agenda"));
  });

  it("refuses a block it does not know", () => {
    const unknown = { component: "iframe", label: "nav.contacts" } as unknown as Block<MessageKey>;
    expect(() => draw(unknown)).toThrow('unknown building block: {"component":"iframe"');
  });

  it("renders interactive forms with typed actions, disables inert buttons and escapes HTML", () => {
    const saveAction: PluginActionRef = "bottega.shelf.save@1";
    const staticBlocks: readonly Block<MessageKey>[] = [
      { component: "button", label: "settings.language.save" },
    ];
    expect(hasInteractiveAction(staticBlocks)).toBe(false);

    const interactiveBlocks: readonly Block<MessageKey>[] = [
      {
        component: "field",
        input: "text",
        name: "note",
        label: "settings.language.label",
        required: true,
        value: "<script>alert(1)</script>",
      },
      {
        component: "button",
        label: "settings.language.save",
        variant: "primary",
        submit: true,
        action: saveAction,
      },
      {
        component: "button",
        label: "nav.contacts",
      },
    ];
    expect(hasInteractiveAction(interactiveBlocks)).toBe(true);

    const html = renderToStaticMarkup(
      <InteractiveBlocks blocks={interactiveBlocks} t={t} onAction={() => undefined} />,
    );
    expect(html).toContain("<form");
    expect(html).toContain(`data-plugin-action="${saveAction}"`);
    expect(html).toContain('type="submit"');
    expect(html).toContain('value="&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(html).not.toContain("<script>");
    // The button without an action stays disabled.
    expect(html).toContain('<button type="button" disabled="" class="button button--secondary">');

    // Pending submissions keep focusable controls enabled via aria-disabled/readOnly,
    // and field-level validation links aria-invalid and aria-describedby.
    const pendingInvalidHtml = renderToStaticMarkup(
      <InteractiveBlocks
        blocks={interactiveBlocks}
        t={t}
        pending
        invalidField="note"
        errorId="plugin-err-1"
        onAction={() => undefined}
      />,
    );
    expect(pendingInvalidHtml).toContain('aria-invalid="true"');
    expect(pendingInvalidHtml).toContain('aria-describedby="plugin-err-1"');
    expect(pendingInvalidHtml).toContain('readOnly=""');
    expect(pendingInvalidHtml).toContain('aria-disabled="true"');
    expect(pendingInvalidHtml).toContain('aria-busy="true"');
    // The active submit button stays focusable (no native disabled attribute).
    expect(pendingInvalidHtml).not.toMatch(/type="submit"[^>]*disabled=""/);
  });

  it("draws a declarative 3D model block with accessible empty state and static description", () => {
    expect(CORE_MODEL_FORMATS).toEqual(UI_MODEL_FORMATS);
    expect(CORE_MODEL_LIMITS).toEqual(UI_MODEL_LIMITS);
    const modelBlock: Block<MessageKey> = {
      component: "model",
      label: "contacts.list",
      description: "settings.language.hint",
      empty: "contacts.empty",
      format: "obj",
    };
    const html = draw(modelBlock);
    expect(html).toContain('data-model-viewer=""');
    expect(html).toContain('data-format="obj"');
    expect(html).toContain("Contatti");
    expect(html).toContain("Ancora nessun contatto.");
  });
});
