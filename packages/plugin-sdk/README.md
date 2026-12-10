# @weft/plugin-sdk

The kit a plugin uses to talk to Weft. A plugin runs in its own process (that process is a later slice) and reaches the core only through this client.

Every call carries the context token the core issued. The token is opaque. The client does not read it and does not decide grants. The core does, on every call, in a later slice.

Methods:

- `records.read` — one resource, one record, the fields named in the call
- `records.write` — `create` or `update`, with the fields named in the call
- `actions.call` — a core action named `<id>@<version>`, the same form as S03

`createTestHarness` is an in-process core for tests. It issues one token and answers calls that present it. It does not install a plugin, render a view or check grants.

The manifest schema lives in `@weft/plugin-manifest`. The view blocks live in `@weft/plugin-ui`.

## Licence boundary

This folder is MIT licensed (see `LICENSE` here), unlike the rest of the repository, which is AGPL-3.0-only. The MIT licence of this folder puts no condition on the licence of a plugin that uses it. Whether a whole plugin may use a licence other than the AGPL depends on what else it contains: see [docs/licensing.md](../../docs/licensing.md).

To keep that true:

- code here must never reference AGPL code (the core app, official plugins, tooling), by import, re-export, `require`, dynamic import, path alias or symlink; module targets must be static. CI fails otherwise (`pnpm check:licenses`);
- the whole runtime dependency graph must be permissively licensed and verifiable; a dependency whose licence cannot be verified fails the check;
- every source file starts with `// SPDX-License-Identifier: MIT`;
- code moved here from AGPL folders needs a formal relicensing by whoever holds its rights. Do not copy it.
