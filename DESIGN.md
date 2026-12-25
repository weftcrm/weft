# Weft design system

The running workspace follows [weftcrm.com](https://weftcrm.com/). The FigCraft boards and migration notes describe the original Appearance proposal.

This file describes how Weft looks and why. It covers:

- the principles;
- the tokens and their values;
- type, spacing, corners, shadows and focus;
- the base components;
- what a company may change with the theme editor;
- accessibility;
- how plugins inherit the theme.

The app uses the `WORKSPACE` palette in `design/identity/source/tokens.py`. The original `COLOR` palette remains the contract for saved themes, shared by Python, TypeScript and PostgreSQL. The design folder contains

- the FigCraft file, `design/identity/weft-identity.figcraft`;
- the 2x screen PNGs, in `design/identity/screens/`;
- the CSS variables, in `design/identity/weft-tokens.css`.

`design/identity/README.md` lists the screens and explains how to regenerate them, and where to get the fonts.

## 1. Principles

1. **Keyboard first, visibly.** Every frequent action has a key, and the key is shown next to the action: on buttons, menu items, navigation and footers. `⌘K` opens the command bar from anywhere. `⌘J` asks Weft. `J`/`K` move through rows, `X` selects, `↵` opens, `Esc` goes back. People learn the shortcuts by seeing them, not by reading a help page.
2. **Dense, but with air.** A list row is 40 px high. Body text is 13 px. Lines are hairlines, not boxes. Spacing follows a 4 px grid, and groups are separated by space before lines.
3. **One strong colour.** The action colour is the only saturated colour on a screen. It marks the primary button, the active item, the selection and the focus ring. Everything else is a cool neutral, apart from status colours, which are always soft tints.
4. **Separate content with lines.** Use depth for the search key, primary entry action, live preview, menus, dialogs and dragged cards.
5. **Show who acted.** Use the actor name and time. Reserve the orange thread for real AI events and the woven brand artwork.
6. **Same look everywhere.** Core screens and plugin screens use the same parts. A company changes the theme once, and everything follows.

## 2. Colour tokens

Names are `group/role`. In CSS they become `--group-role`, for example `--text-primary`. Each person chooses light or dark.

### Surfaces and lines

| Token          | Light       | Dark        | Use                              |
| -------------- | ----------- | ----------- | -------------------------------- |
| `bg/chrome`    | `#FCFCFA`   | `#11131F`   | Sidebar, app frame               |
| `bg/surface`   | `#FFFFFF`   | `#191B2F`   | Work area, cards                 |
| `bg/subtle`    | `#F6F7FC`   | `#21253E`   | Chips, table head, hover         |
| `bg/raised`    | `#FFFFFF`   | `#191B2F`   | Menus and dialogs                |
| `bg/select`    | `#F0F1FC`   | `#161930`   | Selected row with a checkbox     |
| `bg/active`    | `#ECEEF9`   | `#303452`   | Navigation and tabs              |
| `desk/mark`    | `#404DC3`   | `#BCC4FF`   | Selected stripes and icons       |
| `bg/scrim`     | `#11132B99` | `#11132B99` | Behind dialogs                   |
| `line/default` | `#DCDDE4`   | `#363950`   | Dividers, card borders           |
| `line/strong`  | `#DCDEEC`   | `#3B4160`   | Secondary buttons, keys          |
| `line/control` | `#858590`   | `#72727D`   | Inputs, checkboxes, slider thumb |

`line/control` is the border of a control that has nothing else to show where it is: an empty input or an unchecked checkbox on a background of the same colour. It reaches 3:1 on every surface it sits on (WCAG 1.4.11). `line/default` and `line/strong` only separate areas, so they stay light.

### Text

| Token            | Light     | Dark      | Use                           |
| ---------------- | --------- | --------- | ----------------------------- |
| `text/primary`   | `#141521` | `#F7F8FF` | Default text                  |
| `text/secondary` | `#535664` | `#BFC3D9` | Labels, secondary cells       |
| `text/muted`     | `#595E75` | `#C0C6DC` | Metadata, placeholders, hints |

`text/muted` is darker than many design systems use, so that it still reaches 4.5:1 on every surface.

### Action colour (Indigo, the default theme)

The company theme replaces these seven tokens **as a set**: see section 7. Indigo's values are tuned by hand (a slightly bluer dark hover, a lighter dark link colour); every other colour gets the derived values. The hand-tuned set passes the same check as any derived one.

| Token            | Light     | Dark      | Use                                      |
| ---------------- | --------- | --------- | ---------------------------------------- |
| `accent/default` | `#4F5BD5` | `#4F5BD5` | Primary button, checkbox, active marks   |
| `accent/hover`   | `#4350C4` | `#5D69E0` | Hover on accent fills                    |
| `accent/pressed` | `#3A45AE` | `#4450C8` | Pressed accent fills                     |
| `accent/soft`    | `#F0F1FC` | `#1B1E33` | Active chips, AI cards, soft buttons     |
| `accent/text`    | `#3E4ABE` | `#ADB6FF` | Links, active labels, selected outlines  |
| `accent/on`      | `#FFFFFF` | `#FFFFFF` | Text on accent fills (5.54:1 both modes) |
| `focus/ring`     | `#4F5BD5` | `#C0C8FF` | Keyboard focus ring                      |

### Feedback

| Token                                             | Light                             | Dark                              |
| ------------------------------------------------- | --------------------------------- | --------------------------------- |
| `success/text` / `success/soft` / `success/solid` | `#17693F` / `#E3F5EC` / `#1C7A4B` | `#6FD3A8` / `#14291F` / `#2F9E68` |
| `warning/text` / `warning/soft` / `warning/solid` | `#7F4F0B` / `#FBF0DE` / `#B7791F` | `#E8B46A` / `#2E2416` / `#D69E2E` |
| `danger/text` / `danger/soft` / `danger/solid`    | `#B42318` / `#FDECEA` / `#C4320A` | `#FF8A80` / `#331A1A` / `#C2392F` |
| `danger/on`                                       | `#FFFFFF`                         | `#FFFFFF`                         |

### Status palette (fixed hues)

Contact statuses, tags and avatars pick one of eight fixed hues. Companies choose the hue for each status, but cannot change the hue values themselves, so status contrast never depends on the theme.

| Hue    | Light bg / text       | Dark bg / text        |
| ------ | --------------------- | --------------------- |
| gray   | `#EFEFF2` / `#4A4A55` | `#24242B` / `#B4B4BE` |
| blue   | `#E6F0FB` / `#1D4F8C` | `#152536` / `#8CBDF2` |
| indigo | `#ECEEFC` / `#3A45AE` | `#1F2340` / `#A5ADF5` |
| violet | `#F2ECFB` / `#5B3A99` | `#261D38` / `#C3A8F0` |
| teal   | `#E2F4F3` / `#145C59` | `#132A29` / `#7DD3CC` |
| green  | `#E3F5EC` / `#17693F` | `#14291F` / `#6FD3A8` |
| amber  | `#FBF0DE` / `#7F4F0B` | `#2E2416` / `#E8B46A` |
| red    | `#FDECEA` / `#A32015` | `#331A1A` / `#FF8A80` |

Default mapping: New → blue, In contact → amber, Qualified → violet, Customer → green, Lost → gray.

## 3. Typography

- **Inter** for all text, through `--font-sans`. Amounts, dates in tables and counters use tabular figures (`font-variant-numeric: tabular-nums`).
- **JetBrains Mono** for keys (`⌘ K`), section markers, identifiers, colour values and the logo.
- Text never goes below 11 px. Use capitals sparingly for labels and contextual headings.

| Style         | Size / line | Weight | Tracking | Use                                    |
| ------------- | ----------- | ------ | -------- | -------------------------------------- |
| `display`     | 24 / 32     | 575    | −0.4 px  | Empty states, onboarding               |
| `title-lg`    | 20 / 28     | 590    | −0.3 px  | Record name (contact, deal)            |
| `title`       | 15 / 22     | 590    | −0.1 px  | Page and dialog titles                 |
| `heading`     | 14 / 20     | 590    | 0        | Section and card headings              |
| `body`        | 14 / 20     | 450    | 0        | Default UI text, table cells           |
| `body-strong` | 14 / 20     | 540    | 0        | Names, emphasised cells, buttons       |
| `small`       | 12 / 17     | 440    | 0        | Metadata, helper text, timestamps      |
| `label`       | 11 / 16     | 600    | +0.4 px  | Table heads, group labels (upper case) |
| `desk`        | 16 / 23     | 500    | 0        | Reading and task labels                |
| `amount-lg`   | 20 / 28     | 600    | −0.2 px  | Totals (tabular figures)               |
| `mono`        | 12 / 16     | 550    | 0        | Keys, ids (JetBrains Mono)             |

Text size is a company setting:

- **Compact** multiplies every size and line height by 0.92.
- **Normal** multiplies by 1.
- **Large** multiplies by 1.12.

The rules for every style, in this order:

1. size = size × factor, rounded to the nearest 0.5 px (halves round up), and never under 11 px;
2. line height = line height × factor, rounded the same way, and never under 1.25 × the size from step 1, also rounded.

Compact scales `body` from 14/20 to 13/18.5. Large yields 15.5/22.5. Labels never fall below 11 px.

A few texts keep a fixed size, never under 11 px, and do not follow the setting: the "Aa" font specimens in the theme editor, the logo, monospaced values (keys, ids, colour codes, error codes), the phone screens (which follow the phone's own text size) and the typed query in the command bar (16 px). Everything else, avatar initials included, uses a text style. `tx()` in the scripts refuses any text under 11 px, and `make.py` checks the generated FigCraft script for it.

## 4. Spacing, corners, shadows, focus

**Spacing** uses a 4 px grid, with 2 px and 6 px for tight insides:

`0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48` (tokens `space/0` … `space/12`).

Page padding is 24 px. A card's inner padding is 12 to 16 px. The gap between sections is 16 to 24 px.

**Corners** derive from one company setting, the base. It can be 0 to 14 px and defaults to 6.

| Role          | Rule             | Default | Used by                       |
| ------------- | ---------------- | ------- | ----------------------------- |
| `radius/xs`   | max(base − 2, 0) | 4       | Keys, checkboxes, badges      |
| `radius/sm`   | base             | 6       | Buttons, inputs, rows, panels |
| `radius/md`   | base + 2         | 8       | Larger popovers               |
| `radius/lg`   | base × 2         | 12      | Large corners                 |
| `radius/full` | 999              | —       | Avatars, switches             |

**Shadows.** The workspace is flat. The preview desk, search key and entry action add the small cast shadows defined in the generated stylesheet.

| Token            | Light                                       | Dark                                       |
| ---------------- | ------------------------------------------- | ------------------------------------------ |
| `shadow/popover` | `0 4 12 −2 #10101A1A` + 1 px `line/default` | `0 4 16 −2 #00000080` + 1 px `line/strong` |
| `shadow/dialog`  | `0 16 48 −8 #10101A3D`                      | `0 16 48 −8 #000000B3`                     |
| `shadow/drag`    | `0 8 24 −6 #10101A33`                       | `0 8 24 −6 #000000B3`                      |

**Focus.** The ring is 3 px of `focus/ring` outside the control, with a 3 px gap in the surface colour, so it shows on any background. It appears on keyboard focus only (`:focus-visible`) and is never removed. The ring is a box shadow, which forced-colors mode (Windows High Contrast) drops. So every focusable element also carries a 2 px transparent outline, and in `@media (forced-colors: active)` that outline becomes `2px solid Highlight`, the system's own focus colour. In lists, the keyboard cursor is a 2 px inner ring on the row.

## 5. Base components

The component board, `design/identity/screens/40-components-*`, shows every part below in its states: default, hover, pressed, focus and disabled.

- **Button.** At least 36 px high in compact tools and 42 px for main actions, `radius/sm`, `body-strong` label, an optional icon on the left and an optional key on the right. The four variants are:
  - **primary**: one per view, the main action;
  - **secondary**: line/strong border on the surface;
  - **ghost**: no border, for toolbars;
  - **danger**: only for destructive actions, which always ask for confirmation.

  Disabled buttons use muted ink on the subtle surface.
- **Input.** 42 px high, `line/control` border (3:1) and `radius/sm`. A search input shows its key (`/`). An error turns the border `danger/text` and puts a one-line fix below, for example "Missing domain: e.g. name@example.com".
- **Badge.** Shows status. It is 20 px high, `radius/xs`, uses a hue tint with a 6 px dot, and its text is `small` at weight 500.
- **Chip.** A filter. It shows its value and an `×` to remove it. The "+ Filter" chip is dashed and shows its key, `F`.
- **Checkbox and tri-state.** Off: `line/control` border (3:1) on the surface. On and partial: an `accent/default` fill with an `accent/on` mark. The fill is the indicator, so it must reach 3:1 on every background a checked box sits on: `bg/surface`, and `bg/select` in a selected row. Both pairs are in the contrast check.
- **Keys** (`kbd`): 12 px mono on a `line/strong` outline, `radius/xs`.
- **Avatar.** Initials on a hue tint, 20 to 56 px. The initials use a text style at weight 600, so they follow the company text size and the 11 px floor: `label` for 20 to 28 px, `small` for 32, `body-strong` for 36, `title` for 48 and `title-lg` for 56.
- **Segmented control.**
- **Navigation item.** Icon, label and the key sequence, for example `G C`. The active item uses `bg/active`, an ink label and a 3 px mark. The compact rail exposes names on keyboard focus. In the full rail, five fibres from each ribbon cross above Shortcuts. The artwork follows the navigation mark and the orange stitch. It fades into the rail and disappears below 144 px of free height, in compact mode, in forced colours and on the bottom bar. On a phone the bottom bar scrolls sideways and the notifications stay at its end. An entry that goes on past an edge fades out there, 20 px on the left and 32 px beside the notifications. The fades never move and cover nothing at the two ends of the bar. Forced colours have no fade.
- **Table row.** 40 px high with a hairline bottom border:
  - selected: `bg/select`;
  - keyboard cursor: inner focus ring.

  Bulk actions keep their own space so every selected row stays reachable.
- **Command bar** (`⌘K`). Search opens immediately on paper. Its maximum width is 530 px. Only the results scroll. A selected option has a stripe, panel fill and indigo text.
- **Menu, tooltip and toast.** Menus and toasts use `bg/raised` and `shadow/popover`. A tooltip is inverted (`text/primary` fill) and shows the shortcut. A toast offers Undo (`⌘Z`) instead of asking "are you sure?" for actions that can be undone.
- **AI card.** Uses `accent/soft`, the sparkle icon and the label "Weft summary", along with its age and its sources, for example "from 12 activities and 4 notes".

The drawn screens are listed in `design/identity/README.md`: the contact list and page, the deal pipeline and page, the command bar, the agenda, the status settings, three empty states, four error states, the five theme-editor states and two phone screens (390 px wide). Each one exists in light and dark.

### Record pages

The contact page (`02`) and the deal page (`06`) share one layout:

- a breadcrumb with the position in the list (`3 of 20`) and `K`/`J` to move to the previous or next record;
- a head with the name, its status badge, the key facts and the actions with their keys;
- tabs with counts, then a work column on the left and a details column on the right (AI card, data, related records).

The deal page adds a **stage stepper** under the head. Passed stages are `accent/soft` with a check, the current stage is `accent/default` with the days spent in it, and later stages show their probability. "Next stage" (`⇧L`), "Won" (`W`) and "Lost" (`⇧W`) sit in the head. Line items are a plain table with a total "excluding VAT"; the amount in the head is the same total, with the weighted value under it.

### Statuses and stages (`07`)

Contact statuses and deal stages are edited in _Settings → Statuses and stages_. The rules:

- Every status or stage uses **one of the 8 fixed tints** (section 2), chosen from a picker that shows each tint as a real badge, with its name. Colour values cannot be typed, so every status stays readable in light and dark, with any company theme.
- Each row shows: a drag handle, the badge, a note such as "default for new ones", the number of records in it, the tint and a `⋯` menu. Deal stages also show their probability, and the closing stages (won, lost) are marked "closed".
- Order is changed by dragging or with `⌥↑` / `⌥↓`. `N` adds a status or stage.
- Changes save on their own; the page says so in its header. There is no "Save" button.
- Deleting a status that is in use asks where its records go. Nothing is left without a status.

### Empty states (`08`–`10`)

An empty state is a short block in the middle of the area that would hold the content:

- one icon in a 48 px circle, on the soft tint of its tone (`accent` for a fresh start, neutral for "nothing found");
- a `title` that says what is missing, in plain words: "No contacts yet", not "No data";
- one or two lines of `body` in `text/secondary` that say what the thing is for, or why the list is empty;
- the actions, with their keys. At most one is primary.

The rest of the page keeps its frame: the header, the tabs, the filters and the table head or the pipeline columns stay in place, so the person sees where content will appear.

- **First use** (`08`) offers the ways to start as cards: import a file (`I`), create by hand (`N`), ask Weft (`⌘J`). A link to a sample file sits under them.
- **Empty pipeline** (`09`) keeps the empty columns and puts the explanation in a floating card over them.
- **No search results** (`10`) repeats the query in the title and offers next steps as a list with keys: remove the filters (with the count of results without them), search everywhere, create the record with that name.

### Error states (`11`–`14`)

Errors follow the same block as empty states, with the `danger` or neutral tone, and these rules:

- **Say what happened and what to do**, in the person's words. Codes go in a quiet mono line ("Error 504 · request 7f3a-21c9 · 14:32") with "Copy details", for support only.
- **Form validation** (`11`). Fields are checked on leaving the field and again on save. A field in error has a `danger/text` border and one line under it with the fix, for example "The domain after the @ is missing: for example name@example.com". A **warning** (`warning/text`) does not block saving, for example a phone number that already belongs to another contact, with a link to it. When saving fails, a summary at the top of the form says how many fields need fixing and links to them, and focus moves to the first one.
- **Page load error** (`12`). The frame of the page stays; the block replaces only the content, with "Retry" (`R`) as the primary action.
- **Offline** (`13`). Work continues. A `warning/soft` banner across the top says the person is offline and how many changes are waiting, with "Retry now". Saved changes show a toast: "Note saved on this device, sent when back online". Nothing is lost and nothing asks for confirmation.
- **Permission denied** (`14`). Say who can see the record, not why the person cannot. Offer "Ask for access" (`A`) and the way back (`G C`), and name who can grant access.

Errors are never only red: they always carry an icon and text.

## 6. Logo

The logo is `> weft`: lower case, JetBrains Mono Bold, with the `>` in the action colour. The rest of the word is `text/primary`. The files are in `design/identity/logo/`:

- `weft-logo-light.svg`: on white;
- `weft-logo-dark.svg`: on dark navy, `#11131F`;
- `weft-symbol.svg`: the `>` alone, on white;
- `weft-favicon.svg`: a white `>` on indigo. It is also the icon of the web app.

Every file has square corners and a solid background from edge to edge. Each one also comes as a large PNG: 2240 px wide for the logo, 1024 px for the symbol and the favicon.

In the SVGs the text is converted to outlines, so they render the same without the font.

## 7. Company theme

A person with the Owner role can change the look for the whole company in _Settings → Company appearance_. For now only the Owner role changes it; a separate right that the owner can give to other roles may come later.

### What a company may change

| Setting       | Options                                           | Default   |
| ------------- | ------------------------------------------------- | --------- |
| Action colour | Any colour (8 suggested swatches, or a hex value) | `#4F5BD5` |
| Font          | Inter, Geist, IBM Plex Sans, Nunito               | Inter     |
| Text size     | Compact, Normal, Large                            | Normal    |
| Corners       | 0–14 px (base)                                    | 6 px      |

Nothing else can change:

- **No custom CSS.** No other colours, no logo colours.
- **Light or dark is not a company setting.** Each person chooses it in their own preferences.

### Ready themes

Ready themes are a starting point. Choosing one fills in the four settings, which the company can then adjust.

| Theme            | Colour    | Font          | Size    | Corners |
| ---------------- | --------- | ------------- | ------- | ------- |
| Indigo (default) | `#4F5BD5` | Inter         | Normal  | 6 px    |
| Sober            | `#3D4451` | IBM Plex Sans | Compact | 4 px    |
| Warm             | `#B4532A` | Nunito        | Large   | 10 px   |

Theme names are interface strings and are translated like any other. In Italian they are **Indaco**, **Sobrio** and **Caldo**; in English, **Indigo**, **Sober** and **Warm**. The stored value is a stable key (`indigo`, `sober`, `warm`), never the label. The screens show the Italian labels; the FigCraft modes use the English names.

### How one colour becomes seven tokens

Weft derives all seven accent tokens from the chosen colour (`derive()` in `theme.py`). Mixing is per sRGB channel, and "until" means in 2% steps.

| Token            | Light                                                                                   | Dark                                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `accent/default` | the chosen colour                                                                       | the chosen colour, mixed toward white until it reaches 3:1 on the dark surface and on the dark `bg/select` (unchanged if it already does)  |
| `accent/on`      | white or `#1B1B21`, whichever contrasts more with `accent/default`                      | the same rule, on the dark `accent/default`                                                                                                |
| `accent/hover`   | 12% away from the label colour (toward black under white text, toward white under dark) | 10% toward white, and pressed 10% toward black, when the label keeps 4.5:1 on both; otherwise 12% and 24% away from the label, as in light |
| `accent/pressed` | 24% away from the label colour                                                          | see hover                                                                                                                                  |
| `accent/soft`    | 90% toward white                                                                        | 80% toward the dark surface                                                                                                                |
| `accent/text`    | toward black until it passes every `accent/text` pair and 4.5:1 on `accent/soft`        | toward white, with the same test on the dark surfaces                                                                                      |
| `focus/ring`     | `accent/default` if it passes every `focus/ring` pair (3:1), else `accent/text`         | the same rule                                                                                                                              |

Indigo keeps the hand-tuned display values in section 2. After validation, `workspaceTokens` checks custom text against tint, active tabs and soft panels. It adjusts the text and focus mark toward black or white if needed. The chosen fill and label stay intact.

### One check decides

The derived set is not trusted on its own. `check_pairs()` in `tokens.py` is the one validator. It runs on the final tokens, in light and in dark, against every pair in the table in section 8 (96 checks). Its result drives everything the editor shows:

- the colour section's line: the lowest button-text and link ratios with "AA in light and dark", or how many checks fail;
- the warning and its two proposals;
- the flag in the preview;
- the summary under the preview: "Contrast checked on 96 colour pairs", or "8 checks under the threshold" with "88 of 96 pass";
- whether **Apply…**, `⌘↵` and the confirmation's final button are enabled.

Every ready theme and every proposal passes it. `make.py` stops the build if one does not, and also runs the correction flow on a set of edge colours (`#777777`, which fails by a hair, very light, very dark, pure yellow, red, green and blue): every proposal must pass, Apply must follow the validator, and the warning must be complete with two, one or no proposals.

### Contrast check and the warning

After every change, the editor runs the check. When a pair fails:

- the editor says so in plain words, for example "White text on this yellow is hard to read: 1.9:1, needs at least 4.5:1. Checkmarks and active marks on white also drop to 1.9:1 (needs 3:1)";
- it marks the problem in the preview;
- it proposes up to two fixes, each applied with one click. Each one is a complete theme that passes every check before it is shown:
  1. **White text**: the nearest shade of the colour, searched darker and lighter in 2% steps at the same time, whose whole set passes with white text. For `#F2B33D` this is `#966F26` (white text 4.5:1). This is the recommended fix, and the editor says "Darken to" or "Lighten to" depending on the side it found.
  2. **Dark text**: the nearest shade, again searched on both sides, whose whole set passes with `#1B1B21` text. For `#F2B33D` this is `#AE812C` (text 4.8:1, marks 3.0:1).

  A fix that does not exist is left out. With one, the warning says "One fix that passes every check"; with none, it says that no nearby shade passes and asks for another colour. Ratios in the warning are cut to one decimal, never rounded up, so a failing 4.48:1 reads 4.4:1.

"Apply…", `⌘↵` and the confirmation's **Apply to everyone** all stay disabled until every pair passes.

### Editing flow

The editor takes the full screen:

- The settings are on the left.
- The preview, on the right, uses the real screens: contacts, deals and calendar. It switches between light and dark.
- Only the person editing sees the preview until the change is applied.

The settings panel never scrolls out of sight:

- Each setting (ready themes, action colour, font, text size, corners) is a **section that opens and closes**. A closed section keeps one row with its current value, for example "Normal · 13" or "6 px", so the whole state is readable at a glance.
- The editor opens the section the person is working on and closes the others when space runs out. A contrast warning opens the colour section.
- The footer, with the change count, **Back to default** and **Apply…**, is fixed at the bottom of the panel, so the key controls are always on screen.

The preview shows every setting, the text size included: text in the preview grows or shrinks with Compact, Normal and Large, while the layout keeps its sizes.

The other rules:

- Changed settings show a "changed" dot. The footer counts the unapplied changes.
- `⌘Z` undoes the last change. **Back to default** restores Indigo in one click.
- **Apply…** (`⌘↵`) opens a confirmation. It shows:
  - what changes, as old → new;
  - the result of the contrast check;
  - who will see it.

  Nothing reaches other people before this confirmation.
- After applying, the editor shows who applied it and when, with a one-click **Restore** of the previous look. A toast offers Undo.

## 8. Accessibility

- **Contrast.** Every text pair reaches WCAG 2.2 AA, at least 4.5:1, in both modes. Lines and UI marks such as the focus ring, solid states and the borders of inputs and checkboxes (`line/control`) reach at least 3:1. The full table is below and on `design/identity/screens/41-tokens.png`. The same check runs on every company theme before it can be applied.
- **Keyboard.**
  - Every action can be reached without a mouse.
  - Shortcuts use one letter in context, `G` + letter to move between sections, `⌘K` for everything else and `?` to list them all.
  - Single-character shortcuts (a letter, a digit or a symbol with no modifier, including `G` sequences) work only when focus is not in a text field: an input, a text area, a content-editable area or the command bar's search. There they type the character. Each person can turn them off in their own preferences (_Preferences → Keyboard → Single-key shortcuts_); shortcuts with `⌘` or `Ctrl` stay on. This meets WCAG 2.1.4 (Character Key Shortcuts).
  - The focus ring is always visible on keyboard focus.
- **Not colour alone.** Status badges carry a label and a dot. An overdue date also says "today" or "overdue", and errors have an icon and text.
- **Motion.** Commands, navigation and theme switches respond immediately. Routine feedback lasts 120–160 ms. A disclosure plus rotates 45° over 180 ms and the welcome arrow moves 3 px in 200 ms. The busy indicator runs only while a form is submitting.
- **Welcome and rail artwork.** Both use the same single entrance. The warp slides in over 500 ms, the weft reveals from 120 to 980 ms, and the orange thread reveals from 530 to 1,200 ms. The artwork reserves its final size and leaves the sign-in action usable. Sign-in, recovery and signed-in content panels start at rest. Every animation and transition requires `prefers-reduced-motion: no-preference`.
- **Text size.** The company's text size is a floor: browser zoom and system text size still apply on top of it.

### Contrast of every pair (Indigo)

The columns give the minimum required, then the ratio in light and in dark. The `line/control` rows are the UI pairs for controls that only their border identifies.

| Pair                                 | Minimum | Light | Dark  |
| ------------------------------------ | ------- | ----- | ----- |
| `text/primary` on `bg/surface`       | 4.5:1   | 18.12 | 16.00 |
| `text/primary` on `bg/chrome`        | 4.5:1   | 17.64 | 17.44 |
| `text/primary` on `bg/subtle`        | 4.5:1   | 16.94 | 14.17 |
| `text/primary` on `bg/raised`        | 4.5:1   | 18.12 | 16.00 |
| `text/primary` on `bg/select`        | 4.5:1   | 16.13 | 16.31 |
| `text/secondary` on `bg/surface`     | 4.5:1   | 7.28  | 9.70  |
| `text/secondary` on `bg/chrome`      | 4.5:1   | 7.09  | 10.58 |
| `text/secondary` on `bg/subtle`      | 4.5:1   | 6.81  | 8.60  |
| `text/secondary` on `bg/select`      | 4.5:1   | 6.48  | 9.89  |
| `text/muted` on `bg/surface`         | 4.5:1   | 6.40  | 9.97  |
| `text/muted` on `bg/chrome`          | 4.5:1   | 6.23  | 10.87 |
| `text/muted` on `bg/subtle`          | 4.5:1   | 5.98  | 8.83  |
| `text/muted` on `bg/raised`          | 4.5:1   | 6.40  | 9.97  |
| `text/muted` on `bg/select`          | 4.5:1   | 5.69  | 10.16 |
| `accent/on` on `accent/default`      | 4.5:1   | 5.54  | 5.54  |
| `accent/on` on `accent/hover`        | 4.5:1   | 6.60  | 4.60  |
| `accent/on` on `accent/pressed`      | 4.5:1   | 7.95  | 6.51  |
| `accent/text` on `bg/surface`        | 4.5:1   | 7.17  | 8.81  |
| `accent/text` on `bg/chrome`         | 4.5:1   | 6.98  | 9.60  |
| `accent/text` on `bg/select`         | 4.5:1   | 6.38  | 8.97  |
| `accent/text` on `accent/soft`       | 4.5:1   | 6.38  | 8.52  |
| `success/text` on `success/soft`     | 4.5:1   | 5.93  | 8.46  |
| `success/text` on `bg/surface`       | 4.5:1   | 6.71  | 9.33  |
| `warning/text` on `warning/soft`     | 4.5:1   | 6.15  | 8.09  |
| `warning/text` on `bg/surface`       | 4.5:1   | 6.94  | 9.01  |
| `danger/text` on `danger/soft`       | 4.5:1   | 5.75  | 7.06  |
| `danger/text` on `bg/surface`        | 4.5:1   | 6.57  | 7.42  |
| `danger/on` on `danger/solid`        | 4.5:1   | 5.52  | 5.36  |
| `focus/ring` on `bg/surface`         | 3:1     | 5.54  | 10.45 |
| `focus/ring` on `bg/chrome`          | 3:1     | 5.39  | 11.39 |
| `focus/ring` on `bg/select`          | 3:1     | 4.93  | 10.65 |
| `accent/default` on `bg/surface`     | 3:1     | 5.54  | 3.06  |
| `accent/default` on `bg/select`      | 3:1     | 4.93  | 3.12  |
| `success/solid` on `bg/surface`      | 3:1     | 5.34  | 5.01  |
| `warning/solid` on `bg/surface`      | 3:1     | 3.64  | 7.09  |
| `danger/solid` on `bg/surface`       | 3:1     | 5.52  | 3.16  |
| `line/control` on `bg/surface`       | 3:1     | 3.65  | 3.57  |
| `line/control` on `bg/chrome`        | 3:1     | 3.55  | 3.89  |
| `line/control` on `bg/subtle`        | 3:1     | 3.41  | 3.16  |
| `line/control` on `bg/raised`        | 3:1     | 3.65  | 3.57  |
| `hue/gray/text` on `hue/gray/bg`     | 4.5:1   | 7.62  | 7.50  |
| `hue/blue/text` on `hue/blue/bg`     | 4.5:1   | 7.15  | 7.91  |
| `hue/indigo/text` on `hue/indigo/bg` | 4.5:1   | 6.89  | 7.21  |
| `hue/violet/text` on `hue/violet/bg` | 4.5:1   | 7.24  | 7.74  |
| `hue/teal/text` on `hue/teal/bg`     | 4.5:1   | 6.83  | 8.67  |
| `hue/green/text` on `hue/green/bg`   | 4.5:1   | 5.93  | 8.46  |
| `hue/amber/text` on `hue/amber/bg`   | 4.5:1   | 6.15  | 8.09  |
| `hue/red/text` on `hue/red/bg`       | 4.5:1   | 6.62  | 7.06  |

All 96 checks pass. To run the check, go to `design/identity/source` and run `python3 tokens.py`.

## 9. Plugins inherit the theme

Plugins describe their UI with the declarative blocks in `packages/plugin-ui` (button, list, field and so on). The core draws those blocks with the base components above, so a plugin:

- has **no styles of its own**: no CSS, no colours, no fonts;
- inherits automatically the company theme (colour, font, size, corners), the person's light or dark choice, and the focus and keyboard behaviour;
- appears in the core's slots, for example `contact.detail.tab`, and in the sidebar under its own group with a "plugin" label.

A plugin can pick a status hue from the fixed palette and an icon from the core's icon set, and nothing more. A company's theme therefore cannot break a plugin, and a plugin cannot break the theme.

## 10. Migration notes for the Appearance slice

Nothing in `apps/web` changes with this draft. When the Appearance slice replaces the tokens in `apps/web/app/globals.css` with `weft-tokens.css`, these are the mappings and decisions:

- **`--color-accent` has two jobs today.** It fills the primary button (`.button--primary`) and colours the active navigation label (`.shell__link[aria-current]`). In the new tokens these are different tokens: fills use `--accent-default` (hover `--accent-hover`, pressed `--accent-pressed`); text uses `--accent-text`. A fill colour that passes 3:1 as a mark often fails 4.5:1 as text, so every use must be checked and moved to one or the other.
- **`--color-accent-text` is the label on the fill**, not a text colour. It becomes `--accent-on`. `--color-accent-soft` becomes `--accent-soft`, and `--color-focus` becomes `--focus-ring`.
- **Neutrals.** `--color-page` → `--bg-chrome`, `--color-surface` → `--bg-surface`, `--color-text` → `--text-primary`, `--color-muted` → `--text-secondary` (or `--text-muted` for hints), `--color-border` → `--line-default` for dividers and `--line-control` for input and checkbox borders.
- **`--radius` becomes a scale.** Today one `--radius` is used for buttons, inputs, cards and menus. Map buttons, inputs, chips and rows to `--radius-sm`, cards and popovers to `--radius-md`, dialogs to `--radius-lg`, keys and badges to `--radius-xs`. The company setting is `--radius-base`; the others derive from it.
- **Badges.** Today `.badge--*` holds its own colours, with eight keys: grey, blue, teal, green, amber, orange, red, violet. The new palette has gray, blue, indigo, violet, teal, green, amber, red (`--hue-<name>-bg` and `--hue-<name>-text`; no separate edge colour). Stored keys need a mapping: `grey` → `gray`, `orange` → `amber`; `indigo` is new. If keys are stored in the database, this is a data migration with a test, not a CSS rename.
- **Light and dark.** Today dark mode follows `@media (prefers-color-scheme: dark)` only. In the new model each person chooses Light, Dark or System in their preferences. The app writes `data-mode="light"` or `"dark"` on the root element; with System it follows `prefers-color-scheme` and updates when it changes. The person's choice always wins over the system. The `color-scheme` property should follow `data-mode`, so form controls and scrollbars match.
- **Company theme.** The server writes the company's inputs (`--theme-*-light`, `--theme-*-dark`, `--radius-base`, `--font-sans`, `--text-scale`) on the root element, which also carries `data-theme` and `data-mode`. The editor's preview sets them on its own element with `data-theme` and `data-mode`, so the derived tokens are computed again there and the rest of the page is unchanged.
- **Fonts.** Today the app uses system fonts. Inter, and the theme fonts a company picks (Geist, IBM Plex Sans, Nunito), should be served by Weft itself (self-hosted WOFF2, `font-display: swap`, only the weights in section 3), never from a third-party CDN, so self-hosted installs work offline and send nothing to outside services. Only the company's chosen font is loaded. JetBrains Mono is loaded for keys and ids.
- **Type.** Font sizes and line heights move to the `--type-<style>-size`, `-line`, `-weight` and `-tracking` tokens, so the text-size setting reaches every screen.
- **One migration for core and plugins.** Plugins have no styles of their own (section 9), so moving the blocks in `packages/plugin-ui` to the new tokens updates every plugin at once.

## 11. Files

| Path                                     | What                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| `design/identity/weft-identity.figcraft` | Source design file: pages Desktop, Theme editor, Phone, Components, Tokens, Logo |
| `design/identity/screens/`               | Every screen at 2x, light and dark                                               |
| `design/identity/logo/`                  | Logo, symbol and favicon (SVG and PNG)                                           |
| `design/identity/weft-tokens.css`        | The tokens as CSS variables (generated)                                          |
| `design/identity/source/`                | The scripts that generate all of the above (`make.py` runs them in order)        |
