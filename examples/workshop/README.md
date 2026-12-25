# Workshop plugin

The sample configures a pair of panels on a quote, records a measurement on a
contact and compares finishes without selecting a customer. All values in the
browser test are synthetic.

## Try it in Weft

Use the signed package workflow in Settings. Package `manifest.json` and the
two files of `screens/` with `createPrivatePluginPackage`, using the target
company ID and trusted publisher and reviewer keys. Install the package after reviewing its
grants. The owner browser suite does this through the real upload form in
`apps/web/test/browser/owner.browser.test.ts` (S42).

1. Open **Panel simulator** from the app menu. Enter a width and select
   finishes. A simulator can calculate but has no subject or save action.
2. Open **Workshop survey** on an assigned contact at one of your sites.
   Continue to the reference, review free text and explicitly confirm.
3. Choose **Configure panels** on a saved draft quote line. Choose
   **Survey sheet** as the origin and pick the survey confirmed in step 2:
   its width and finish appear as proposals that you accept or change.
   Choose two sides and the person for each side. Correct the reference and
   exclude the optional note. The reviewed copy separates sides A and B.
   Reopen after acceptance to see the frozen sheet.

The manifest-only example uses the core's `binding: "fields"` for a signed,
data-only projection. To run the calculation in `plugin.mjs`, remove
`binding` from all three flows, increment the package version and sign it
together with the other files. This variant needs a verified runner. It converts centimetres to
millimetres for each selected finish. The host rejects a package that combines
code and the data-only binding. `plugin.mjs` is never delivered to the
browser. Only the files of a declared screen are.

For the executable fixture, `workshopFiles` in `package.ts` prepares the files
and adds sample consent, catalog and source declarations. The database suite
runs that signed package through the host with a test supervisor. Linux S42
uses the same files, the application and its supervisor with a socket fixture
that runs only this checked-in sample. Other platforms run the data-only
variant of the browser test.

## Interaction contract

A format 2 declarative view can add `content.flow` alongside its localized
title, messages and blocks. The host handles navigation, validation and
printing. Use a button without an action as the launcher. Steps can reference a
contact model by its localized block key. Each step groups choices, numbers
with units and bounds, short text and notes. Mark sensitive controls
`protected`. A `side` starts a group for the reviewed printout. Common
fields appear on each side.

The optional `lineKind` selects a kind declared by this plugin. A historical
line uses `extension` to select the matching schema and a read-only
`inspect` operation. The host resolves the exact quote, revision and line.
The runner receives the selected line and totals as read-only data. It cannot
change a price, tax, quantity or quote status. `access: "owner"` restricts the
flow. Optional `catalog` and `source` select declared company and subject
resources with value read grants. Each read is limited to 500 records and
2 MiB of serialized data. The host rejects the entire read with
`too_many_records` if either limit is exceeded. Subject sources
require a consent purpose and live evidence.

`calculate` and `inspect` reference read operations. `confirm` references
an internal write and requires a record type with create and read grants and
a declared number series. No action may declare calls, an MCP entry or a
separate record binding. The runner receives `PluginFlowInput` in the
standard start frame and returns `FlowOutput` in the done frame. Summary
pairs and table rows contain plain strings, up to 32 rows per collection,
256 characters per cell and 16 KiB for the result. The host rejects other
keys, malformed rows and host RPC attempts.

With `purpose`, the host checks current evidence on each request. The
`manual` message describes the alternative without protected inputs, models,
subject sources or earlier protected values. Historical declarations permit
internal reads and reprints only when the consent policy opts in. A new
calculation, confirmation or reviewed copy requires fresh consent in that
mode. Declare a matching `data.consentRequests` entry to open that exact
question on the contact in a separate tab. Use the link or QR option to keep
the operator signed in. Tablet handoff ends the session. A first refusal
keeps manual entry available. After a grant the host reopens the authorized
view and keeps an unsigned manual draft in memory. An answer in the same
browser wakes open editors without broadcasting identity or choice. Other
devices are covered by focus and periodic checks, and every server action
checks the current decision again before it can commit.

On a historical line with several people, the host checks each person's
current consent. The request names the first person who needs to answer.
The operator can choose another recipient. After a response, the dialog
refreshes the list and prioritizes outstanding requests over reviews.
A single person's consent status is never shown for the whole group.
The plugin receives no list of names. A grant that has reached the age
of renewal requires a new answer before another calculation.

Revocation keeps signed sheets readable for authorized staff but
stops calculation. Reviewed copies then omit protected fields. When rights
processing erases health data, a removal notice replaces those values and
the host discards calculated output. Authorized staff can also reprint a
frozen sheet from its contact after disabling or removing the plugin. If a
draft quote line is removed, its archived sheet identifies that change.
The reader still needs the quote and line permissions. An erasure request
involving a retained sheet requires manual review and closes archive access
while that request is pending.

Confirmation appends a numbered sheet with author, server time, template,
values, output and review decisions. The plugin cannot update that sheet.
The counter, subject links, decisions and audit commit together. This is
explicit attributed confirmation, with no external signature service.
Every short text and note in a printable flow must declare `review`.
Each entered text requires inclusion, correction or exclusion. Mandatory text
cannot be excluded. The reviewed printout uses only reviewed fields and
ordinary structured inputs, excluding arbitrary runner output. The internal
copy keeps original text.

The browser retains unsaved edits in memory and warns on close or reload.
A retry uses the same request ID. HTTP 409 distinguishes newer state, lost
access, changed consent, disabled, changed and unverifiable packages.
Reopen to reauthorize or compare the current version with the draft.

## Ask and wait

`workshop.estimate@1` is an interactive operation: a page asks for the length
of a set of panels and waits for the answer. The manifest declares its closed
input and output. `plugin.mjs` reads the last estimate of the contact, computes
the new one, writes it to `workshop.estimate` and returns the length with the
previous one. Weft remembers the key with the saved estimate and keeps no
answer, so a call repeated with the same key saves nothing more and answers
`already_saved`. It needs the executable package and a verified runner:

```js
const response = await fetch("/plugins/com.example.workshop/interactive", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    contactId,
    operation: "workshop.estimate@1",
    input: { width: 60, pieces: 2 },
    key, // One crypto.randomUUID() for each intention, kept for a retry.
  }),
  signal: page.signal, // Leaving the page ends the call.
});
```

A page repeats a `busy` answer after `Retry-After`, and a lost answer with the
same key. After `already_saved` it asks for the present state with
`workshop.latest@1`, a read operation that takes no input and no key.

## Panel guide, a full page screen

`screens` in the manifest declares **Panel guide**: a page that a person follows
on a tablet to choose the width and the number of panels, with a drawing to
scale. `screens/guide.js` draws it and `screens/guide.css` styles it. Open it
from the **Workshop survey** tab of a contact.

The page runs in an isolated frame. It asks for the length with
`weft.call("workshop.estimate@1", { width, pieces })`, and Weft adds the contact
and the key. When the answer is `already_saved`, it asks
`workshop.latest@1` for the length that is saved. The page keeps the choice when an answer is late or refused, so the
person can try again. The drawing works without a runner. The answer needs the
executable package and a verified runner, as above.

`scene` in the manifest lets the page show its drawing in a second window, for a
television. `guide.js` sends the width and the number of panels with `weft.show`
at each change, and draws the same picture from `weft.onScene`, without controls.
Select **Second display** in the bar to open it.

`workshop.fit@1` saves the next step of a visit in `workshop.fitting`, a company
record type with subjects that the action names in `linked`. `plugin.mjs` reads
the steps of the visit with one `records.series`, stops if `highest` shows that a
step is missing, and creates `<visit>_01`, `<visit>_02` and so on. Each record
belongs to the contact of the call alone and names the person who asked, from
`input.operatorId`. The page chooses `visit` once, for example with
`crypto.randomUUID()`, for each contact. If two pages save the same number, one
gets `conflict` and asks again.

## A personal document

`withDocument` in `package.ts` adds `workshop.plan@1` and the files of `documents/`. The operation answers with a
[personal document](../../docs/site/content/docs/developers/plugins.mdx): a plan of the panels with a drawing and a
table, in the language that the page asks for. `plan.json` holds the one board that every plan repeats, and `plan.css`
the style. Weft checks the three parts and saves the plan with the consent for `archive`. It then opens from the contact,
under **Documents**, and prints on one A4 sheet. All values are invented.

## Choose a shelf, from a screen to a quote

`shelf.json` holds what a second variant of the sample adds to `manifest.json`: a kind of line with
[declared rules](../../docs/site/content/docs/developers/plugins.mdx#quote-lines-with-declared-rules)
and the screen **Choose a shelf**. `withShelf` in `package.ts` joins the two. The kind needs quotes,
so this variant requires the Sales plugin, and the plain sample does not.

`screens/shelf.js` lets a person choose a model, a width and a finish, then calls `weft.propose`.
Weft checks the line, opens the page of a new quote and shows the summary. The screen keeps the
choice when the answer is not `opened`. Set a price for each article of `shelf.json` before you
try it: a combination without a price is refused.

## Make the sheets of an order

`withSheets` in `package.ts` adds three documents to the package with the shelf. `workshop.order@1` reads
the checked data of each line for the PDF of the customer. `workshop.production@1` answers with the
[rows of the production sheet](../../docs/site/content/docs/developers/plugins.mdx#checked-lines-and-the-production-sheet),
one group for the shelf and one for each side. Weft prints them for the shop. The same operation answers for the
[supplier of one line](../../docs/site/content/docs/developers/plugins.mdx#supplier-document-of-a-checked-line), with the
approved words of `supplierRows` and the width as a number of `supplierNumbers`.

## Import a settings file

`withImport` in `package.ts` adds one kind of settings file to the signed package: the rates of
the workshop, which only the owner reads. The owner chooses a JSON file on the page of the plugins:

```json
{
  "version": 1,
  "oak": 42,
  "ash": 38,
  "hour": 30
}
```

`workshop.check_rates@1` receives the text of the file and the values imported before. It answers
with the names of declared fields, line numbers and declared refusals. It has no access to records,
to the network or to the browser.

## Structure of a product line

The line flow uses every optional part of engine `0.1.1`, so its manifest
declares `"engines": { "weft": ">=0.1.1 <1.0.0" }`:

- `origin` chooses typed values or a survey. The `survey` sheet block
  appears only for a survey and reads `width` and `finish` of the confirmed
  contact survey. `width` and `finish` declare `prefill` from it.
- `edge` appears only for the `plus` model. `stock` picks a record of the
  `workshop.stock` catalogue by search and pages; `depth` is proposed from it.
- `layout` decides the sides: `single` shows one joined piece, `two` shows
  sides A and B and the choice of `person_a` and `person_b`, contacts linked
  to the quote's contact. The protected `note` of side B belongs to
  `person_b` and needs that person's consent.
- In the executable variant, `propose` names `workshop.measure@1`, which
  proposes a reference for step 2 from the width of step 1.

The host drops hidden answers, resolves only the chosen people, sheets and
records, and checks them again at confirmation. The sheet records the read
sheets, the picked records, which values were proposed or typed, and the
person and purpose of each protected value. Erasure for one person and one
purpose removes only that person's values; a withdrawal closes them on the
reviewed copy.
