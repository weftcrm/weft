# @weft/plugin-sdk

The kit a plugin uses to talk to Weft. The S29 engineering runner starts a plugin in its own process and sends RPC through a broker.

Every call carries the opaque context token the core issued. The core decides grants on every call. See the [plugin developer guide](../../docs/site/content/docs/developers/plugins.mdx#engineering-code-runner) for the live transport and supported operations.

Methods:

- `records.list` — paged read of a declared resource with `fields`, optional `limit` (1–50) and `cursor` (or empty `{}` for read-only assistant list actions)
- `records.read` — one resource, one record, the fields named in the call
- `records.series` — `readSeries({ resource, prefix })`: every record of the current contact, in a company record type with subjects, whose key starts with the prefix, up to 99, in one moment, with the highest number ever used. An interactive operation can call it for the types in `linked`
- `records.write` — `create` or `update` (with optional `expectedVersion` for optimistic concurrency and `idempotencyKey`), with the fields named in the call
- `actions.call` — an action named `<id>@<version>`, the same form as S03

The card can declare a delete grant for the future host. This SDK has no direct record delete method.

The caller supplies the transport and token. Requests and replies are plain JSON, up to 64 KiB each and 16 levels below the root. Each client and test harness enforces a per-work call budget (`maxCalls`, default and maximum 16) and exposes `remainingCalls`. The client allows 5 seconds for a call by default. Set `timeoutMs` from 1 to 30,000 ms and use the abort signal passed to `transport.send(request, signal)` to stop transport work after a timeout.

The harness is available only through `@weft/plugin-sdk/testing`. With a manifest, it validates the card and checks the resource, operation and every field for a record call. It checks the exact versioned action against the card's `calls` lists. Omit the manifest for transport-only tests. An admitted request still needs an explicit `handle` callback to supply its fictional core reply. Use `harness.run(handler)` to give the plugin a client and assert the result or inspect `harness.calls`. The live core checks the current actor, record and target permissions.

The view blocks live in `@weft/plugin-ui`. See the [plugin developer guide](../../docs/site/content/docs/developers/plugins.mdx).

## Licence boundary

This folder is MIT licensed (see `LICENSE` here), unlike the rest of the repository, which is AGPL-3.0-only. The MIT licence of this folder puts no condition on the licence of a plugin that uses it. Whether a whole plugin may use a licence other than the AGPL depends on what else it contains: see [docs/licensing.md](../../docs/licensing.md).

To keep that true:

- code here must never reference AGPL code (the core app, official plugins, tooling), by import, re-export, `require`, dynamic import, path alias or symlink; module targets must be static. CI fails otherwise (`pnpm check:licenses`);
- the whole runtime dependency graph must be permissively licensed and verifiable; a dependency whose licence cannot be verified fails the check;
- every source file starts with `// SPDX-License-Identifier: MIT`;
- code moved here from AGPL folders needs a formal relicensing by whoever holds its rights. Do not copy it.
