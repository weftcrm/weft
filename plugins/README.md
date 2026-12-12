# Official plugins

Official Weft plugins live here, one folder each. They are licensed AGPL-3.0-only, like the core; their templates and texts (in `<plugin>/content`) are CC0-1.0 so that anyone can reuse them in their own plugins.

Plugins add to the slots the core provides and never change core screens. Each plugin declares its data and actions in a manifest (`packages/plugin-manifest`), and the core blocks anything the manifest does not declare.

Private plugins and customer-specific plugins never go here: each lives in its own private repository.

| Plugin                       | Status      |
| ---------------------------- | ----------- |
| [`saluti`](saluti)           | demo        |
| [`vendite`](vendite) (Sales) | placeholder |

Put each official package's shipped files in its `release/` directory and
list every relative file path in the adjacent `release-files.json`.
The inventory includes `manifest.json`, any bundled code, and any shipped
content. Keep workspace metadata, dependencies, and tests beside the
release directory. A placeholder becomes a release package when both the
directory and its inventory are present. Run `pnpm --filter @weft/core build`
and commit the generated release manifest with any package changes.
