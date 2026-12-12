# Weft

Weft is an open source modular platform with AI at the center, launched as a CRM.

It has a small core that every company needs (contacts and companies, activities and calendar, users and permissions, custom record types, automations, files, notifications, an action log, an AI layer and MCP), official plugins such as Sales, and sector packages on top. Anyone can write a plugin. Every feature is an action that people can use by clicking and that AI can use on their behalf, within the same permissions. Weft needs only the app and a PostgreSQL database, and runs in our cloud, on your own server, or on a single computer.

**Status:** early development. See [Status](wiki/status.md) for what is on `main`.

Parts of Weft were written with AI coding assistants, under human direction and review.

## Layout

| Folder                     | What it is                                              | Licence                                    |
| -------------------------- | ------------------------------------------------------- | ------------------------------------------ |
| `apps/web`                 | the Weft core (Next.js app)                             | AGPL-3.0-only                              |
| `apps/desktop`             | desktop app (Tauri), placeholder                        | AGPL-3.0-only                              |
| `packages/core`            | framework-independent core: database, roles, tenancy    | AGPL-3.0-only                              |
| `packages/plugin-sdk`      | kit for plugin authors: types, RPC client, test harness | MIT                                        |
| `packages/plugin-ui`       | UI components for plugins                               | MIT                                        |
| `packages/plugin-manifest` | plugin manifest schema                                  | MIT                                        |
| `plugins/`                 | official plugins, starting with `vendite` (Sales)       | AGPL-3.0-only; templates and texts CC0-1.0 |
| `tooling/license-check`    | CI check of the licence boundary and SPDX headers       | AGPL-3.0-only                              |
| `tooling/test-guards`      | regression tests for the CI test guards in `scripts/`   | AGPL-3.0-only                              |
| `docs/`                    | developer documentation                                 |                                            |

## Stack

Next.js 16, TypeScript, PostgreSQL 19 (every test also runs on 18), pnpm workspaces, Biome, Vitest. Desktop app: Tauri, with Electron as the fallback.

Authentication: Better Auth 1.7.30 (email and password), with Weft's own two-step sign-in, lockout and password reset; see [Status](wiki/status.md).

## Getting started

```sh
pnpm install
pnpm lint && pnpm check:licenses && pnpm typecheck && pnpm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

### Try the personal agenda

Sign in as the fictional Giulia. Open Anna's contact, schedule a call in **Activities**, then select its date in **Agenda**. Open the entry to return to Anna. From the same contact, assign Luca a task by searching for his name and entering a due time. Luca's agenda stays empty for that task while Anna is outside his contact scope. See the [contacts guide](docs/site/content/docs/crm/contacts.mdx#activities-and-tasks).

## Licence

The core and the official plugins are licensed under the [GNU AGPL-3.0-only](LICENSE). The plugin SDK, the plugin UI kit and the manifest schema are MIT, and the templates and texts in `plugins/*/content` are CC0-1.0: using them never forces a plugin under the AGPL. Using them does not by itself make every plugin free of the AGPL either: a plugin that copies or modifies code, UI components, schemas or texts from the core or from official plugins (other than the CC0 content) can take on AGPL obligations, depending on what it takes, how it is combined and how it is distributed or offered. The intended boundary is a plugin that talks to Weft only through the manifest, the plugin RPC protocol and the MIT libraries. The UI kit includes a Unicode-3.0 data extract and a generated character table licensed MIT AND Unicode-3.0. Details in [NOTICE](NOTICE) and [docs/licensing.md](docs/licensing.md). A plugin exception under AGPL section 7 is drafted in [PLUGIN-EXCEPTION.md](PLUGIN-EXCEPTION.md). It is not in force: it takes effect only through a written grant by the holders of the rights in the covered AGPL code, and no additional permission has been granted for any code.

Weft™ is used by Matteo Eusebi as a trademark; see NOTICE.
