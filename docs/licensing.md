# Licences and plugins

This page explains which licence applies where in this repository, and what plugin authors can rely on. It is a summary, not legal advice.

## Map

| What                                    | Licence             | Where                                       |
| --------------------------------------- | ------------------- | ------------------------------------------- |
| Weft core                               | AGPL-3.0-only       | `apps/web` and everything not listed below  |
| Official plugins                        | AGPL-3.0-only       | `plugins/<name>`                            |
| Templates and texts of official plugins | CC0-1.0             | `plugins/<name>/content`                    |
| Plugin SDK                              | MIT                 | `packages/plugin-sdk`                       |
| Plugin UI kit                           | MIT                 | `packages/plugin-ui`                        |
| Generated character table               | MIT AND Unicode-3.0 | `packages/plugin-ui/src/view-characters.ts` |
| Unicode data extract                    | Unicode-3.0         | `packages/plugin-ui/tools/ucd-17.0.0.txt`   |
| Plugin manifest schema                  | MIT                 | `packages/plugin-manifest`                  |

The UI kit’s generated character table carries the [Unicode notice](../packages/plugin-ui/UNICODE-LICENSE.txt) for its source data. See [NOTICE](../NOTICE) for both Unicode-derived files.

The AI builder is a separate, closed product and is not in this repository. Private plugins live in their own repositories.

## What the AGPL means here

Running Weft, including an unmodified copy that people use over a network, does not by itself trigger AGPL section 13. Section 13 applies if you **modify** Weft and your modified version supports users interacting with it remotely through a computer network. You must then prominently offer all those remote users the Corresponding Source of the version you run, at no charge, through a network server. Offering only a diff or the source of your changes is not enough.

If you convey copies, sections 4 to 6 apply. Copies of the source follow sections 4 and 5. Copies in object form (for example the desktop app or self-host packages) follow section 6, which sets the specific ways to provide the Corresponding Source and, where it applies, the installation information. Check the packages you actually distribute, not only the repository root.

The AGPL grant is irrevocable for the duration of copyright in the code, as long as you meet its conditions (sections 2 and 8). The MIT licence has no stated end date and requires that its copyright and permission notice be kept. A later change of licence or of rightsholder does not withdraw permissions already granted for copies already received.

## Plugins

A plugin that is written only with the MIT kit, runs in a separate process, talks to the core only through the plugin RPC channel, and does not contain code, texts, schemas, templates or UI components from the core or from official plugins (other than the CC0 content described below) is very likely **not** a derivative work of the core. These are favourable indications, not a safe harbour for every integration: what matters is the protected material actually taken, how it is combined and what is done with it, and in the end a court decides.

### Reusing templates and texts of official plugins

To the extent he holds the relevant rights, Matteo Eusebi applies CC0 1.0 Universal, including its public license fallback, to the material in `plugins/*/content/`. Any plugin, under any licence, may copy and adapt that material. CC0 does not cover moral rights that the law does not allow to be waived, patents, trademarks, or rights of third parties. This permission covers only those `content` folders: templates, texts, schemas or UI found anywhere else in the core or in official plugins are licensed under the AGPL. Copying them can bring AGPL obligations with it, depending on the protected material taken, how it is combined and whether the result is conveyed or, once modified, offered over a network.

### The draft plugin exception

To remove the remaining doubt, Weft intends to grant the **Weft Plugin Exception** (draft in [PLUGIN-EXCEPTION.md](../PLUGIN-EXCEPTION.md)). It takes effect only through a written grant by the holders of the rights in the covered code; a lawyer's review alone does not put it in force. Until then it is **not in force** and gives no permission: no additional permission has been granted for any code. As drafted, it would cover only the code licensed under AGPL-3.0-only, not the MIT or CC0 parts, and would cover a plugin only if:

- the plugin interacts with Weft only through the published manifest format, the plugin RPC protocol and the MIT libraries (SDK and UI kit); and
- the plugin contains no AGPL part of Weft or of an official plugin, in source or object form.

It would **not** cover modifications of the core or of official plugins (a modified official plugin stays AGPL), nor user interfaces that embed AGPL components of Weft. It would apply only to AGPL code whose rightsholders granted it, as listed in `NOTICE`, and anyone who conveys a copy, modified or not, may remove it from that copy, so downstream copies can lose it.

A program that only uses the public REST API or the MCP server is, in the project's view, likely a separate program. Like the plugin indications above, this is not a guarantee: it depends on the facts of each case.

## Rules for this repository

- The licence of every path is set in [`license-policy.json`](../license-policy.json). It must match the licence map documented in [NOTICE](../NOTICE), and package manifests must agree with it. Changes to the policy, NOTICE and the licence gate need the owner's explicit review.
- MIT folders never reference AGPL code (imports, re-exports, `require`, dynamic imports, path aliases, package `imports`/`exports` under every condition, CSS imports, symlinks), module targets in MIT code are static, and the locked runtime dependency graph of MIT packages, including optional variants for other platforms, is permissive and verifiable. CI enforces this with `pnpm check:licenses`.
- Every source file, anywhere in the repository, has exactly one SPDX header comment, first in the file, whose full expression matches the policy for its path. Licence files carry the canonical text.
- CC0 `content` folders, and everything below them, hold only inert formats with no active content.
- Code moves from AGPL to MIT only through a formal relicensing by whoever holds its rights.
- External contributions are paused. When they open, they will need the signed CLA ([CLA.md](../CLA.md)); contributions to CC0 folders also need the CC0 dedication described there (section 2A, and the corporate clause in section 12 when an employer holds the rights).
