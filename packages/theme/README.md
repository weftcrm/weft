# @weft/theme

Licence: AGPL-3.0-only. Internal package, not published.

The look of Weft as code, from [DESIGN.md](../../DESIGN.md):

- `tokens.ts`: the colour tokens, the fixed status hues and the pairs of the contrast check;
- `derive.ts`: how one action colour becomes the seven accent tokens (`derive`), the one validator (`failures`) and the editor's correction flow (`correction`, `nearestPassing`);
- `company.ts`: a company theme (action colour and its label, font, text size, corners), the ready themes, and the CSS custom properties the app writes on the root element (`themeVariables`).

The rules are ported from the Python reference in [`design/identity/source`](../../design/identity/source) (`contrast.py`, `tokens.py`, `theme.py`). `test/python-reference.json` holds the reference's own answers for the ready themes, the proposals for yellow and the edge colours of `make.py`; regenerate it with `python3 design/identity/source/parity.py` and the parity test compares this package with it. The database has a third copy of the validator (`weft.theme_failure_count`, migration `0029_appearance.sql`), which a database test compares with this package.

## Rendered workspace

`COLOR` and `themeTokens` implement the stored Appearance contract. The CSS generator reads the `WORKSPACE` palette. The app and its live preview both use `workspaceTokens` to resolve the desk, custom text accents and navigation. The same 96 checks cover each palette. Tests also measure focus and text on active tabs, tint and soft panels.

## Colours as typed and canonical colours

The three validators agree on canonical input only: a colour written `#RRGGBB` in capitals. Only the boundary where a person types a colour takes it raw: `normalizeHex` (and `companyTheme`, which calls it) accepts lower case, surrounding spaces, a missing `#` and the short form `#RGB`, and answers the canonical colour or nothing. Everything behind that boundary is given canonical colours:

- `weft.theme_failure_count` in the database answers `-1` (refused) to any colour that is not canonical, so its check constraint refuses it; `weft.company_theme_set` answers `22023`. The web form and `setCompanyTheme` in the core canonicalise first.
- The Python reference (`contrast.py`) is run by `make.py` and `parity.py` on canonical colours only; what it would do with another form is not part of the contract.

`test/company.test.ts` pins the raw forms the boundary accepts and refuses; `packages/core/test/db/appearance.db.test.ts` pins the database's `-1` for the same raw forms.
