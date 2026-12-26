# Official plugins

Official Weft plugins live here, one folder each. They are licensed AGPL-3.0-only, like the core; their templates and texts (in `<plugin>/content`) are CC0-1.0 so that anyone can reuse them in their own plugins.

Plugins add to the slots the core provides and never change core screens. Each plugin declares its data and actions in a manifest (`packages/plugin-manifest`), and the core blocks anything the manifest does not declare.

Private plugins and customer-specific plugins never go here: each lives in its own private repository.

| Plugin                             | Status                                 |
| ---------------------------------- | -------------------------------------- |
| [`google-address`](google-address) | address suggestions, off by default    |
| [`saluti`](saluti)                 | demo                                   |
| [`tax-it`](tax-it)                 | Italy tax regime data                  |
| [`tax-included`](tax-included)     | Final prices without a tax breakdown   |
| [`tax-sm`](tax-sm)                 | San Marino tax regime data, unverified |
| [`vendite`](vendite) (Sales)       | placeholder                            |

Give each official package a `weft` part in its `package.json`. `work` is required:
the group of **Settings, Plugins** that it belongs to (`reply`, `sell`, `after_sales`,
`organise`, `assistant` or `other`). `"offered": false` means that Settings has no
button to install it. In the manifest, `data.touches` says what the code reads, writes and
talks to: the page states it as a fact, so change it in the same commit as the code.
[A test](../packages/core/test/db/plugin-touches.db.test.ts) compares the two. Then add its three texts to the messages of the web
app in English and Italian: `settings.plugins.official.<folder>.name`, `.does` (one
sentence that says what it does) and `.stops` (what no longer works when it stops). The
build fails without `work`, and a unit test fails without the texts. They stay out of
the manifest, because a changed manifest is another release of the plugin.

Put each official package's shipped files in its `release/` directory and
list every relative file path in the adjacent `release-files.json`.
The inventory includes `manifest.json` and any bundled code. Rule data stays
in `content/` and is admitted by the content schema, not copied into
`release/`. Keep workspace metadata, dependencies, and tests beside the
release directory. A placeholder becomes a release package when both the
directory and its inventory are present. Run `pnpm --filter @weft/core build`
and commit the generated release manifest with any package changes.
