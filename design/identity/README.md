# Weft visual identity: screens, tokens, logo

These are the draft screens of Weft's visual identity, for review before any code changes. The design rules are in [`DESIGN.md`](../../DESIGN.md).

| Path                     | What                                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `weft-identity.figcraft` | FigCraft source. Pages: Desktop, Theme editor, Phone, Components, Tokens, Logo                               |
| `screens/`               | Every screen at 2x, light (`-light`) and dark (`-dark`)                                                      |
| `logo/`                  | The `> weft` logo for light and dark, the `>` symbol and the favicon (SVG with outlined text, and large PNG) |
| `weft-tokens.css`        | The tokens as CSS variables                                                                                  |
| `source/`                | The Python scripts that generate everything above                                                            |

The interface copy in the screens is Italian, the first language of the product. All names and companies in them are invented.

## Screens

| File                                         | Screen                                                                           |
| -------------------------------------------- | -------------------------------------------------------------------------------- |
| `01-contacts`                                | Contacts list, with selection and the bulk action bar                            |
| `02-contact-page`                            | Contact page                                                                     |
| `03-deals-pipeline`                          | Deal pipeline                                                                    |
| `04-command-bar`                             | `⌘K` command bar                                                                 |
| `05-agenda`                                  | Agenda                                                                           |
| `06-deal-detail`                             | Deal page: stage stepper, line items, next steps, activity                       |
| `07-status-settings`                         | Settings: contact statuses and deal stages, with the tint picker (8 fixed tints) |
| `08-empty-no-contacts`                       | Empty state: a company with no contacts yet                                      |
| `09-empty-no-deals`                          | Empty state: a pipeline with no deals                                            |
| `10-empty-no-search-results`                 | Empty state: a search that finds nothing                                         |
| `11-error-form-validation`                   | Error: form validation (one error, one warning)                                  |
| `12-error-page-load`                         | Error: a page that does not load                                                 |
| `13-error-offline`                           | Error: offline, with changes kept on the device                                  |
| `14-error-permission-denied`                 | Error: no access to a record                                                     |
| `20`–`24` `theme-editor-*`                   | Theme editor: initial, ready theme, contrast warning, confirmation, applied      |
| `30-phone-contacts`, `31-phone-contact-page` | Phone, 390 px wide                                                               |
| `40-components`                              | Base components and their states                                                 |
| `41-tokens`                                  | Token board with every contrast pair                                             |

### Export sizes

Everything raster is exported at 2x; the SVGs are at 1x.

| Files                          | Format | Size (px)                      |
| ------------------------------ | ------ | ------------------------------ |
| `01`–`14`, `20`–`24` (desktop) | PNG    | 2880 × 1800 (1440 × 900 at 2x) |
| `30`, `31` (phone)             | PNG    | 780 × 1688 (390 × 844 at 2x)   |
| `40-components-*`              | PNG    | 2800 × 2974                    |
| `41-tokens`                    | PNG    | 2800 × 12020                   |
| `logo/weft-logo-*`             | SVG    | 280 × 112                      |
| `logo/weft-logo-*`             | PNG    | 2240 × 896                     |
| `logo/weft-symbol`             | SVG    | 64 × 64                        |
| `logo/weft-symbol`             | PNG    | 1024 × 1024                    |
| `logo/weft-favicon`            | SVG    | 64 × 64                        |
| `logo/weft-favicon`            | PNG    | 1024 × 1024                    |

The PNGs of the screens are saved with a 256-colour palette and no dithering. The screens are flat colours and text, so this looks the same as the full export at about half the weight.

## Fonts

The fonts are not in the repository. All of them are under the SIL Open Font License. `make.py` checks each file against the SHA-256 below and stops if one differs.

| Font           | Version and source                                                                                                                                  | Files used                       |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Inter          | 4.1, `Inter-4.1.zip` from [github.com/rsms/inter/releases](https://github.com/rsms/inter/releases/tag/v4.1)                                         | the static TTFs in `extras/ttf/` |
| JetBrains Mono | 2.304, `JetBrainsMono-2.304.zip` from [github.com/JetBrains/JetBrainsMono/releases](https://github.com/JetBrains/JetBrainsMono/releases/tag/v2.304) | the static TTFs in `fonts/ttf/`  |
| Nunito         | [google/fonts](https://github.com/google/fonts) at commit `604936664fd62c14271209b51f98e7f495dd1a3e`, `ofl/nunito/`                                 | `Nunito[wght].ttf`               |
| IBM Plex Sans  | [google/fonts](https://github.com/google/fonts) at commit `8409f033cd7dee08914990602f0df5f5e70e0c14`, `ofl/ibmplexsans/`                            | `IBMPlexSans[wdth,wght].ttf`     |
| Geist          | [google/fonts](https://github.com/google/fonts) at commit `87a44ad3d4535f7b3a5a715a08e8944f144afd06`, `ofl/geist/`                                  | `Geist[wght].ttf`                |

Nunito, IBM Plex Sans and Geist appear only as theme choices in the theme editor.

SHA-256 of the archives and files:

```text
9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e  Inter-4.1.zip
6f6376c6ed2960ea8a963cd7387ec9d76e3f629125bc33d1fdcd7eb7012f7bbf  JetBrainsMono-2.304.zip
40d692fce188e4471e2b3cba937be967878f631ad3ebbbdcd587687c7ebe0c82  inter/extras/ttf/Inter-Regular.ttf
97ad806f526e41546d46365bb3a393145f75b7b1568913db74549ad8b8dba872  inter/extras/ttf/Inter-Medium.ttf
78a843fade9d4612a5567302fb595b56976eb5fcebf4fea5a5912d638bafcde3  inter/extras/ttf/Inter-SemiBold.ttf
288316099b1e0a47a4716d159098005eef7c0066921f34e3200393dbdb01947f  inter/extras/ttf/Inter-Bold.ttf
31c92d01a8a08528b718a43addf0ad3df0af2ca4b7b3290a452f70f358e14d3d  jbm/fonts/ttf/JetBrainsMono-Medium.ttf
1b3bfa1ed5665a4ce3f9feb68d2d4e40e70bf8b4b7d9a3edd418f321b4e166a0  jbm/fonts/ttf/JetBrainsMono-SemiBold.ttf
5590990c82e097397517f275f430af4546e1c45cff408bde4255dad142479dcb  jbm/fonts/ttf/JetBrainsMono-Bold.ttf
bb55a5ca5c2042335b3991af27c4d0705d0ef41cac6164ac737fd8f2a1e85207  extra/Nunito[wght].ttf
3b031aa4216174205bd8471f88a49b91f093169e9e87bd5262242bc5967fe2e3  extra/IBMPlexSans[wdth,wght].ttf
73894e0448cae90a92b6c2f8732b7bb9acb7b94c418bff559dad4a18e1de9659  extra/Geist[wght].ttf
```

## Tools

| Tool         | Version used                         |
| ------------ | ------------------------------------ |
| FigCraft CLI | 0.20.0                               |
| Python       | 3.9.6 (any 3.9 or later should work) |
| Pillow       | 11.3.0                               |

### What to expect when you regenerate

With these exact fonts and tools, a run reproduces the committed files byte for byte: `weft-tokens.css`, the SVGs, the PNGs and `weft-identity.figcraft`. This was checked by running the build twice and comparing the SHA-1 of every file.

With other versions:

- `weft-tokens.css` and the colour values everywhere still come out the same, because they come only from the Python sources;
- the PNGs can differ by a few pixels at the edges of text and shapes (antialiasing and font hinting), and can differ more if a font version changes its metrics;
- the FigCraft file can differ in bytes while holding the same layers and variables.

## Regenerate

You need Python 3 with Pillow, the FigCraft CLI and the fonts above. The scripts load the fonts for the FigCraft session only. They do not install them.

```sh
cd design/identity/source
python3 make.py <fonts-dir>
```

`make.py` runs, in order:

1. the checks, and stops if any fails:
   - the contrast check on the default theme and every ready theme;
   - the theme editor's correction flow on a set of edge colours (`#777777`, very light, very dark, pure yellow, red, green, blue and the drawn yellow): every proposal passes, Apply follows the validator, and the warning is complete with two, one or no proposals;
   - the icon notices in `NOTICE` and in this README;
2. `css.py`, which writes `../weft-tokens.css`;
3. `generate.py`, which writes the FigCraft script to `../build/weft.json`; the script must have no text under 11 px;
4. `figcraft-cli run`, into an emptied `../build/export/`, with read access only to `<fonts-dir>` and `../build/`, and write access only to `../build/`;
5. `publish.py`, which copies the results into `../screens/` and `../weft-identity.figcraft`. It publishes only the expected files (screens named `NN-name@2x.png` and the four logo files in SVG and PNG) and stops, before writing anything, if the export folder holds anything else or lacks a logo file;
6. `logo.py`, which writes the files of `../logo/` and the icon of the web app, `apps/web/app/icon.svg`. It needs only Pillow and can run alone.

If `figcraft-cli` is not on your `PATH`, set `FIGCRAFT_CLI` to its full path. `--any-fonts` skips the font check, for trying other versions.

Every script writes and deletes only under `design/` (`paths.py`) and refuses any other destination. It also refuses any path that goes through a symlink below `design/`: if `build/` or `build/export/` is a link, `make.py` stops before emptying anything. `make.py` checks this on every run with a self-test that points a link at a sentinel folder under `build/` and verifies that the run stops and the sentinel survives. `build/` is ignored by Git.

`<fonts-dir>` must contain:

- `inter/extras/ttf/Inter-{Regular,Medium,SemiBold,Bold}.ttf`
- `jbm/fonts/ttf/JetBrainsMono-{Medium,SemiBold,Bold}.ttf`
- `extra/Nunito[wght].ttf`
- `extra/IBMPlexSans[wdth,wght].ttf`
- `extra/Geist[wght].ttf`

Export in the same `run` that loads the fonts. A later `figcraft-cli export` sees only the fonts installed on the machine, and falls back to other fonts for any that are missing.

### Script layout

| File                                         | What it holds                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `make.py`                                    | Runs the whole build, after the font and contrast checks                                                |
| `paths.py`                                   | Where the build writes, and the guard that keeps every write under `design/`                            |
| `tokens.py`                                  | The single source of values, and `check_pairs()`, the one contrast validator                            |
| `contrast.py`                                | WCAG contrast ratio                                                                                     |
| `theme.py`                                   | How one company colour becomes the seven accent tokens, the two proposals, the ready themes, text sizes |
| `lib.py` / `parts.py`                        | Script builder, icons and base components                                                               |
| `screens.py` / `screens2.py` / `screens3.py` | The desktop screens                                                                                     |
| `extra.py`                                   | The theme editor, the phone, the boards and the logo                                                    |
| `build.py`                                   | Places every screen on its page, light and dark                                                         |
| `generate.py`                                | Variables (Theme, Size, Color), then the build and the exports                                          |
| `css.py`                                     | Writes `weft-tokens.css`                                                                                |
| `publish.py`                                 | Copies the exports into this folder                                                                     |

## Icons

The icons (58, on a 24 px grid with 1.5 px round strokes) are adapted from two open icon sets: [Lucide](https://lucide.dev) (ISC; names as in `lucide-static` 0.460.0) and [Feather](https://feathericons.com) (MIT; v4.29). `ICON_SOURCES` in `source/lib.py` records, for every icon, the set and the original icon name; the build fails if an icon has no recorded source. The paths were rewritten as single path strings and some were simplified, so they are adaptations, not byte copies. The same notices are in the repository's `NOTICE`.

### Lucide

The LICENSE file of `lucide-static` 0.460.0 (the same as the `0.460.0` tag of the Lucide repository):

```text
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### Feather

```text
The MIT License (MIT)

Copyright (c) 2013-2023 Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
