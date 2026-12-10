# Official plugins

Official Weft plugins live here, one folder each. They are licensed AGPL-3.0-only, like the core; their templates and texts (in `<plugin>/content`) are CC0-1.0 so that anyone can reuse them in their own plugins.

Plugins add to the slots the core provides and never change core screens. Each plugin declares its data and actions in a manifest (`packages/plugin-manifest`), and the core blocks anything the manifest does not declare.

Private plugins and customer-specific plugins never go here: each lives in its own private repository.

| Plugin                       | Status      |
| ---------------------------- | ----------- |
| [`vendite`](vendite) (Sales) | placeholder |
