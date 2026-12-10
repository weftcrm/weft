// SPDX-License-Identifier: MIT

/**
 * The first building blocks of the declarative view schema (design §I.3).
 *
 * A view is data, never code: a plugin describes what it wants to show with
 * these objects, and the Weft core draws them with its own components and
 * styles. A block carries no markup, script or style of its own, so a plugin
 * cannot change how the core looks or behaves.
 *
 * Texts are translation keys, not words: the core looks each key up in the
 * catalog of the viewer's language. `K` narrows the keys, so a caller with a
 * typed catalog gets a compile error for a key the catalog does not have.
 * Data shown as is (a contact's name in a list) is plain text, not a key.
 */

/** The components a view may use. Anything else is refused. */
export const BLOCK_COMPONENTS = ["button", "list", "field"] as const;

export type BlockComponent = (typeof BLOCK_COMPONENTS)[number];

/**
 * A button. On its own it does nothing; with `submit` it sends the form it
 * sits in.
 */
export interface ButtonBlock<K extends string = string> {
  readonly component: "button";
  readonly label: K;
  /** "primary" for the main action of a view; "secondary" (the default) otherwise. */
  readonly variant?: "primary" | "secondary";
  readonly submit?: boolean;
}

/** One row of a list. `title` and `detail` are data, shown as they are. */
export interface ListItem {
  /** Unique within the list. */
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
}

/** A list of rows, with the text to show when there are none. */
export interface ListBlock<K extends string = string> {
  readonly component: "list";
  /** Accessible name of the list. */
  readonly label: K;
  readonly items: readonly ListItem[];
  /** Shown instead of the rows when the list is empty. */
  readonly empty: K;
}

/** One choice of a choice field. `value` is what the form sends. */
export interface ChoiceOption<K extends string = string> {
  readonly value: string;
  readonly label: K;
}

interface FieldBase<K extends string> {
  readonly component: "field";
  /** Name of the value in the form: a lower-case letter, then letters, digits or `_`. */
  readonly name: string;
  readonly label: K;
  /** A short help text under the field. */
  readonly hint?: K;
  readonly required?: boolean;
}

/** A one-line text field. */
export interface TextField<K extends string = string> extends FieldBase<K> {
  readonly input: "text";
  /** The value the field starts with. */
  readonly value?: string;
}

/** A field that offers a fixed list of choices. */
export interface ChoiceField<K extends string = string> extends FieldBase<K> {
  readonly input: "choice";
  /** At least one; values are unique. */
  readonly options: readonly ChoiceOption<K>[];
  /** The value the field starts with: one of the options' values. */
  readonly value?: string;
}

export type FieldBlock<K extends string = string> = TextField<K> | ChoiceField<K>;

export type Block<K extends string = string> = ButtonBlock<K> | ListBlock<K> | FieldBlock<K>;
