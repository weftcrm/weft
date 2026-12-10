# Desktop app (placeholder)

Licence: AGPL-3.0-only.

Nothing is here yet. This folder will hold the Weft desktop app: one person, on one computer, with the same Weft and the same PostgreSQL as the cloud, bundled inside the app.

Decided direction:

- **Tauri** as the shell, with **Electron** as the fallback; the same Weft runs inside both, so switching is cheap.
- PostgreSQL bundled in the app, same major version as the cloud; major upgrades with `pg_upgrade`, downloading the old binaries only when needed, with a way back. If the upgrade fails, the fallback is the move package (export and import).
- Moving between cloud, own server and desktop with an encrypted move package.
- Plugins with code run on the desktop only after the plugin barrier is proven on that platform; until then, only description-only plugins.

Before shipping to customers: restore order for update and import, verified shutdown before cleanup, health check coverage, tests on Windows and Linux, and Apple signing.
