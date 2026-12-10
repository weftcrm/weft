// SPDX-License-Identifier: MIT

/** Name of this package. */
export const UI_KIT_NAME = "@weft/plugin-ui" as const;

export {
  BLOCK_COMPONENTS,
  type Block,
  type BlockComponent,
  type ButtonBlock,
  type ChoiceField,
  type ChoiceOption,
  type FieldBlock,
  type ListBlock,
  type ListItem,
  type TextField,
} from "./blocks";
export { type ParseResult, parseBlock } from "./parse";
