# Weft visual identity: screens, tokens, logo

These are the draft screens of Weft's visual identity, for review before any code changes. The design rules are in [`DESIGN.md`](../../DESIGN.md).

| Path                     | What                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------- |
| `weft-identity.figcraft` | FigCraft source. Pages: Desktop, Theme editor, Phone, Components, Tokens, Logo                            |
| `screens/`               | Every screen at 2x, light (`-light`) and dark (`-dark`)                                                   |
| `logo/`                  | The `> weft` logo for light and dark, the `>` symbol and the favicon (SVG with outlined text, and 2x PNG) |
| `weft-tokens.css`        | The tokens as CSS variables                                                                               |
| `source/`                | The Python scripts that generate everything above                                                         |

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

Screens are 2880 × 1800 (1440 × 900 at 2x). They are saved with a 256-colour palette and no dithering. The screens are flat colours and text, so this looks the same as the full export at about half the weight.

## Fonts

The fonts are not in the repository. All of them are under the SIL Open Font License:

| Font                 | Where to get it                                                                                                                                         | Files used                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Inter 4              | [github.com/rsms/inter](https://github.com/rsms/inter/releases)                                                                                         | the static TTFs in `extras/ttf/` |
| JetBrains Mono 2.304 | [github.com/JetBrains/JetBrainsMono](https://github.com/JetBrains/JetBrainsMono/releases)                                                               | the static TTFs in `fonts/ttf/`  |
| Nunito               | [Google Fonts](https://fonts.google.com/specimen/Nunito) or [github.com/google/fonts](https://github.com/google/fonts/tree/main/ofl/nunito)             | `Nunito[wght].ttf`               |
| IBM Plex Sans        | [Google Fonts](https://fonts.google.com/specimen/IBM+Plex+Sans) or [github.com/google/fonts](https://github.com/google/fonts/tree/main/ofl/ibmplexsans) | `IBMPlexSans[wdth,wght].ttf`     |
| Geist                | [Google Fonts](https://fonts.google.com/specimen/Geist) or [github.com/google/fonts](https://github.com/google/fonts/tree/main/ofl/geist)               | `Geist[wght].ttf`                |

Nunito, IBM Plex Sans and Geist appear only as theme choices in the theme editor.

## Regenerate

You need Python 3 with Pillow, the FigCraft CLI and the fonts above. The scripts load the fonts for the FigCraft session only. They do not install them.

```sh
cd design/identity/source
python3 tokens.py                      # contrast check: must print "failures: 0"
python3 css.py                         # writes ../weft-tokens.css
python3 generate.py <fonts-dir> /tmp/weft.json all /tmp/weft-export
figcraft-cli run /tmp/weft.json --out /tmp/weft-identity.figcraft
python3 publish.py /tmp/weft-export /tmp/weft-identity.figcraft
```

`publish.py` writes `../screens/`, `../logo/` and `../weft-identity.figcraft`.

`<fonts-dir>` must contain:

- `inter/extras/ttf/Inter-{Regular,Medium,SemiBold,Bold}.ttf`
- `jbm/fonts/ttf/JetBrainsMono-{Medium,SemiBold,Bold}.ttf`
- `extra/Nunito[wght].ttf`
- `extra/IBMPlexSans[wdth,wght].ttf`
- `extra/Geist[wght].ttf`

Export in the same `run` that loads the fonts. A later `figcraft-cli export` sees only the fonts installed on the machine, and falls back to other fonts for any that are missing.

### Script layout

| File                                         | What it holds                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `tokens.py`                                  | The single source of values, and the contrast check                                         |
| `contrast.py`                                | WCAG contrast ratio                                                                         |
| `theme.py`                                   | How one company colour becomes the seven accent tokens, the ready themes and the text sizes |
| `lib.py` / `parts.py`                        | Script builder and base components                                                          |
| `screens.py` / `screens2.py` / `screens3.py` | The desktop screens                                                                         |
| `extra.py`                                   | The theme editor, the phone, the boards and the logo                                        |
| `build.py`                                   | Places every screen on its page, light and dark                                             |
| `generate.py`                                | Variables (Theme, Size, Color), then the build and the exports                              |
| `css.py`                                     | Writes `weft-tokens.css`                                                                    |
| `publish.py`                                 | Copies the exports into this folder                                                         |
