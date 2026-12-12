# @weft/theme

Licence: AGPL-3.0-only. Internal package, not published.

The look of Weft as code, from [DESIGN.md](../../DESIGN.md):

- `tokens.ts`: the colour tokens, the fixed status hues and the pairs of the contrast check;
- `derive.ts`: how one action colour becomes the seven accent tokens (`derive`), the one validator (`failures`) and the editor's correction flow (`correction`, `nearestPassing`);
- `company.ts`: a company theme (action colour and its label, font, text size, corners), the ready themes, and the CSS custom properties the app writes on the root element (`themeVariables`).

The rules are ported from the Python reference in [`design/identity/source`](../../design/identity/source) (`contrast.py`, `tokens.py`, `theme.py`). `test/python-reference.json` holds the reference's own answers for the ready themes, the proposals for yellow and the edge colours of `make.py`; regenerate it with `python3 design/identity/source/parity.py` and the parity test compares this package with it. The database has a third copy of the validator (`weft.theme_failure_count`, migration `0029_appearance.sql`), which a database test compares with this package.
