# @weft/plugin-manifest

The plugin manifest (the plugin's identity card), format 2. Weft reads the card before installation and can explain it in plain language.

The card says who the plugin is, which Weft versions it supports, which capabilities it needs and provides (by name, never by plugin id), the record types it adds, the fields it reads and writes (one grant per operation, never `*`), its actions and the actions it calls (`id@version`, the same form as S03), events, declarative views, connectors, schedules and declarative migrations.

The JSON Schema (`MANIFEST_SCHEMA`) defines the bounded, strict shape. `checkManifest(data)` checks that shape and requires one grant per resource and operation, plus unique action, event, line-kind, slot, connector and job identities. Explicit field paths are independent: `address` does not include `address.city`. `CAPABILITIES` is the closed registry for both capability maps. Plugin versions are release triples. Schedules use five numeric or `*` fields. A job may restrict the day of month or the day of week, and its date must be possible. Its zone is `site` or one of the pinned IANA tzdata 2026f names and backward links. The list includes `UTC`, `Europe/Kyiv`, `Europe/Kiev` and `Asia/Kolkata`. The checker refuses unknown properties, wildcards outside schedules, control characters, framed UI and duplicate entries. Weft owns all core actions, emitted events, record types and line kinds. Core subscriptions and calls stay available as references. Connector paths stay relative to a bare HTTPS origin, with one slash between segments.

Use `checkManifestJson(text)` to check a single UTF-8 JSON card, including the byte limit, nesting limit and duplicate object keys. On success both entry points return a frozen normalized manifest and the Italian and English summaries. A refusal includes `issues` with a stable `code` and `path`. `formatManifestIssue(issue, "it")` or `"en"` localizes the message. `errors` holds the English strings.

Declare static bilingual blocks in `ui[].content`. The closed slot registry
accepts `contact.detail.tab` and `app.menu`. The `view` path remains required
for format-2 cards. The core never reads that file. Unknown slots and
components report `unknown_slot` and `unknown_component`, respectively.
`checkStoredManifest(parsed)` applies the same shape and semantic rules to a
parsed card, such as a JSONB value, without rendering summaries.
Optional `data.personExport` (`version: 1`) says how the export of one
person shows each record type: a `title`, an `owner`, the `fields` with their
names and the values that are `withheld`. A shown value that no purpose
erases for the same owner needs `kept`, the reason that it stays.
A signed package can put it in `person-export.json` instead, with shared
`words`: the card names the file and its digest in `data.personExportFile`,
and `checkPersonExportFile(manifest, bytes)` reads it.
Optional `data.touches` states what the plugin `reads`, `writes` and which
`outside` addresses it talks to. It only describes and gives no right.
Optional `data.purposeErasure` (`version: 1`) lists, for each record type
and purpose, `erase`: `record` (the whole record), `parts` (only the listed
`parts`) or `none` (the type is not part of the purpose). A part has a
`path` such as `weight`, `readings[].value` or `readings[].points[].value`,
an optional `owner` path to a contact ID in the same value (or `person`,
a flow person block, for sheets) and `file: true` when it holds a file ID. A whole record can name
its owner the same way. `purposeErasureComplete(manifest, purpose)` is true
only when every record type is declared for the purpose, every protected
flow block is a declared part, and the consent proof and state are erased.
Cards may set `eraseOnDecline`, or promise erasure in their wording, only
when that check is true. Any new card that erases less for a purpose
(an update, a rollback, a reinstall of a retained plugin) needs the owner's
acceptance when it is installed; the database checks it. Storage
callers must bound the size of that value. Use `checkManifestJson` for raw
wire text to check its size, depth and duplicate keys.
`checkManifestView(declaration)` checks only an individual view.

An action can declare `interactive`: an operation that a page calls for one
contact while a person waits. It holds a closed `inputSchema` and
`outputSchema` (every text, number and list has its bound, five levels below
the root), an optional consent `purpose`, and optional `reads`: one to four
company catalogues of the plugin, without an access level, that it only reads.
Optional `linked` names one to eight company record types with subjects. The
operation reads and creates only records whose one person is the contact, and
updates none. A type of `consentEvidence` cannot be there. `readInteractiveValue(value,
schema)` checks and copies one side of a call. A checker that does not know
`interactive` refuses the card as an unknown property.

`screens` declares up to four full page views that the publisher draws with one
script and one style sheet of the package. Each names the interactive operations
it can ask for. The host shows it in an isolated frame, and only from a signed
private package. `screenFile(path)` gives the path inside the package, and
`screenFileProblem(kind, text)` tells whether a file could end the element the
host puts it in. The approval summary says that the publisher draws the page and
lists its operations. With `people: 2` a screen can also work on a second contact,
which a person chooses in the host's own window, and the summary says so. `scene` is
the closed form of what the screen may show in a second window: the schema of an
operation, where every text has an `enum`. The summary lists its fields. `consents`
names up to four purposes of `data.consentRequests` whose question the screen can
ask the host to open, and the summary lists them. A checker that does not know
`screens`, `people`, `scene` or `consents` refuses the card.

`imports` declares up to eight kinds of settings file that the owner imports from the
browser. A kind has an `id`, a `title` in English and Italian, the company record it
fills (`resource` and `key`), its limit `maxBytes` (16,384 at most), the read action
that checks it (`check`), and the closed lists of `fields` and `refusals` that the
check may name, each with its words in both languages. The type is a company type of
the same card, not immutable and not `plugin.reserved`, and the card grants read
(`value`, `version`), create (`record_key`, `label`, `value`) and update (`value`)
on it. A checker that does not know `imports` refuses the card.

`about` is what the author says of the plugin: a `name` (60 characters at most) and
a `description` (200 at most), each in English and Italian, and an optional `work`,
one of `PLUGIN_WORKS`. The host shows them as plain text and says who wrote them. The
summary quotes them. A checker that does not know `about` refuses the card.

## Custom sizes

A signed line kind can add this optional fragment inside `check`, beside `fields` and `item`. The group names a surcharge on the price list. The card cannot provide a price or a rate.

```json
{
  "customSize": {
    "group": "shelves",
    "baseItem": {
      "width": {
        "ranges": [{ "min": 60, "max": 80 }, { "min": 90, "max": 120 }],
        "ceil": [80, 100],
        "cap": 100
      }
    }
  }
}
```

Only whole-number fields in `item` can appear in `baseItem`. Give each field 1–32 ordered, disjoint, inclusive ranges within its limits and 1–128 strictly increasing standard values in those ranges. The optional `cap` must equal the last standard value. Other article fields stay unchanged.

Weft checks the actual values and looks for an exact price first. A withdrawn exact article stays withdrawn. Without an exact price, width 77 uses 80, 85 falls in a gap and 111 uses 100 because of the cap. Without the cap, 111 has no standard size. Only the lookup changes. The line and production documents keep the actual measurements in `item` order.

A card without `customSize` needs no changes. See [custom sizes](../../docs/site/content/docs/developers/plugins.mdx#custom-sizes) for the refusal codes.

## Explain a card

From the repository root:

```sh
node packages/plugin-manifest/src/bin.ts plugin check packages/plugin-manifest/fixtures/vendite.manifest.json
node packages/plugin-manifest/src/bin.ts plugin check packages/plugin-manifest/fixtures/vendite.manifest.json --lang en
```

The same command is available as `weft plugin check <path>` when the package executable is on your path. On Linux and macOS, it reads a regular file up to 128 KiB. Use a path without symlinks or parent traversal. The Vendite example explains which contact fields it reads, which quote fields it creates, which event it emits, its action's risk and core call, and which capabilities it provides. The summary labels the publisher as a plugin declaration.

An action reference in `actions[].calls` uses `id@version`. The summary identifies a `core.` reference such as `core.contact.read@1` as a core action. The core will admit the call later. See the [plugin developer guide](../../docs/site/content/docs/developers/plugins.mdx).

## Licence boundary

This folder is MIT licensed (see `LICENSE` here), unlike the rest of the repository, which is AGPL-3.0-only. The MIT licence of this folder puts no condition on the licence of a plugin that uses it. Whether a whole plugin may use a licence other than the AGPL depends on what else it contains: see [docs/licensing.md](../../docs/licensing.md).

To keep that true:

- code here must never reference AGPL code (the core app, official plugins, tooling), by import, re-export, `require`, dynamic import, path alias or symlink; module targets must be static. CI fails otherwise (`pnpm check:licenses`);
- the whole runtime dependency graph must be permissively licensed and verifiable; a dependency whose licence cannot be verified fails the check;
- every source file starts with `// SPDX-License-Identifier: MIT`;
- code moved here from AGPL folders needs a formal relicensing by whoever holds its rights. Do not copy it.
