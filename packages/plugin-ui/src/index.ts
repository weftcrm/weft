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
  isPluginActionRef,
  type ListBlock,
  type ListItem,
  PLUGIN_ACTION_REF_PATTERN,
  type PluginActionRef,
  type TextField,
} from "./blocks.ts";
export { type ParseResult, parseBlock } from "./parse.ts";
export {
  CONTACT_SLOTS,
  MENU_SLOTS,
  VIEW_COMPONENT_SCHEMA,
  VIEW_CONTENT_SCHEMA,
  VIEW_LIMITS,
  VIEW_SLOT_SCHEMA,
  VIEW_SLOTS,
  type ViewContent,
  type ViewSlot,
} from "./view.ts";
