# @weft/plugin-manifest

The plugin manifest (the plugin's identity card), format 2. Weft reads the card before installation and can explain it in plain language.

The card says who the plugin is, which Weft versions it supports, which capabilities it needs and provides (by name, never by plugin id), the record types it adds, the fields it reads and writes (one grant per operation, never `*`), its actions and the core actions it calls (`id@version`, the same form as S03), events, declarative views, connectors, schedules and declarative migrations.

`checkManifest` refuses the whole card on any unknown property, wildcard field, second grant for the same resource and operation, or plugin id used as a capability. A parent field does not include its children: both paths have to be listed. Framed UI (`kind: "frame"`) is refused until that proof exists. Effect names are a fixed list; `payments.*` is not a name.

This slice does not install, disable or run a plugin. It does not render views or enforce grants. Those are later slices.

## Explain a card

From the repository root:

```sh
pnpm --filter @weft/plugin-manifest exec node src/cli.ts plugin check fixtures/vendite.manifest.json
```

That file is also the `weft` command (`package.json` `bin`). Inside this repository, run it with `node`, the same way the other package commands run. A package that depends on this one gets `weft` on its path.

On the Vendite card that command prints:

```text
Aggiunge preventivi e ordini. Legge nome e telefono dei contatti.
```

`--lang en` prints the English sentence. The same text is `checkManifest(json).summary`. The schema object is `MANIFEST_SCHEMA` (JSON Schema 2020-12). It describes each nested object, including grants, actions, events and migrations. The function is the check Weft runs. It still owns the rules a schema cannot state, such as one grant per operation. The schema does not replace it.

A reference to a core action, in `actions[].calls`, is `core.contact.read@1`. The core admits the call later. This package only checks the form. It does not import the core.

## Licence boundary

This folder is MIT licensed (see `LICENSE` here), unlike the rest of the repository, which is AGPL-3.0-only. The MIT licence of this folder puts no condition on the licence of a plugin that uses it. Whether a whole plugin may use a licence other than the AGPL depends on what else it contains: see [docs/licensing.md](../../docs/licensing.md).

To keep that true:

- code here must never reference AGPL code (the core app, official plugins, tooling), by import, re-export, `require`, dynamic import, path alias or symlink; module targets must be static. CI fails otherwise (`pnpm check:licenses`);
- the whole runtime dependency graph must be permissively licensed and verifiable; a dependency whose licence cannot be verified fails the check;
- every source file starts with `// SPDX-License-Identifier: MIT`;
- code moved here from AGPL folders needs a formal relicensing by whoever holds its rights. Do not copy it.
