# @weft/plugin-ui

The declarative view schema that plugins use to show their screens in the slots the core provides (design §I.3).

A view is data, never code. A plugin describes what it wants to show with building blocks, and the Weft core draws them with its own components and styles. A block carries no markup, script or style of its own, so a plugin cannot change how the core looks or behaves. Plugins add to the predefined slots and never change the core screens.

## Building blocks

| Block    | What it shows                                                                                                             |
| -------- | ------------------------------------------------------------------------------------------------------------------------- |
| `button` | a button; `variant` `primary` or `secondary`; optional typed `action` (`id@version`), and with `submit` it sends its form |
| `list`   | rows of data (`id`, `title`, optional `detail`), and a text shown when there are none                                     |
| `field`  | a labelled form field: `input` `text`, or `choice` with a fixed list of options                                           |

Texts are translation keys (`contacts.empty`), not words: the core looks each key up in the catalog of the viewer's language. The types take the key type as a parameter, so `Block<MessageKey>` with a typed catalog turns a missing key into a compile error. Data shown as it is, such as a contact's name in a list row, is plain text.

```ts
import { type Block, parseBlock } from "@weft/plugin-ui";

const empty: Block = {
  component: "list",
  label: "greetings.list",
  items: [],
  empty: "greetings.empty",
};

const result = parseBlock(JSON.parse(input));
if (!result.ok) console.error(result.errors); // e.g. "block.style: unknown property"
```

`parseBlock` checks that a value is exactly one building block and returns a copy. It is fail-closed: an unknown component, an unknown property, an accessor instead of a plain value (on an object or an array entry, never called), an array with empty slots or extra properties, or a value of the wrong type refuses the whole block.

The manifest validator applies `VIEW_CONTENT_SCHEMA` to the declarative view in
`ui[].content` and checks each block, typed `button.action` references against
`manifest.actions`, unique field names and localized message keys.
`VIEW_SLOTS` lists `contact.detail.tab`, `app.menu` and `sales.quote.line`.
The optional `content.flow` adds typed interactions to the contact and menu
slots. A saved quote line requires a flow and can filter by its own `lineKind`.
The kit exports `Flow`, `FlowBlock`, `FlowState` and `checkValues` for authors.
For views without a flow the core renders
views without button actions in a passive state and turns views with typed
button actions into core-styled interactive forms. See the [developer
guide](../../docs/site/content/docs/developers/plugins.mdx) for a complete entry.

There are no stylesheets here: the licence gate rejects every stylesheet file in MIT paths, and the look of the blocks belongs to the core.

The view character table derives from the [Unicode 17.0.0 UCD](https://www.unicode.org/Public/17.0.0/ucd/). The table is licensed MIT AND Unicode-3.0. See [Unicode License v3](./UNICODE-LICENSE.txt) for its notice.

From this package directory, run
`node tools/generate-view-characters.mjs --ucd /path/to/ucd` to print the
rebuilt table. The generator checks the three source file hashes. Its
`--extract` mode writes only the
property records used by the table. The unit test uses the hash-pinned
extract in `tools/ucd-17.0.0.txt` and compares the generated file byte for
byte. It runs offline.

## Licence boundary

This folder is MIT licensed (see `LICENSE` here), unlike the rest of the repository, which is AGPL-3.0-only. The MIT licence of this folder puts no condition on the licence of a plugin that uses it. Whether a whole plugin may use a licence other than the AGPL depends on what else it contains: see [docs/licensing.md](../../docs/licensing.md).

To keep that true:

- code here must never reference AGPL code (the core app, official plugins, tooling), by import, re-export, `require`, dynamic import, path alias or symlink; module targets must be static. CI fails otherwise (`pnpm check:licenses`);
- the whole runtime dependency graph must be permissively licensed and verifiable; a dependency whose licence cannot be verified fails the check. The package has no runtime dependency today;
- every source file starts with `// SPDX-License-Identifier: MIT`;
- code moved here from AGPL folders needs a formal relicensing by whoever holds its rights. Do not copy it.
