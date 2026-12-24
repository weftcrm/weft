# Plugin screen guards

Each row of [`screen-mutants.mjs`](../scripts/screen-mutants.mjs) takes one guard of the [plugin screens](decisions.md#a-plugin-draws-a-full-page-in-a-frame-that-weft-does-not-trust) away and runs the tests that must notice. The runner first checks that those tests pass with the guard in place. A row counts as caught only when a test ran and failed.

The runner changes files of the checkout and puts them back, so run it where nobody else works. It needs `DATABASE_URL` and the three browsers ([how to install them](../CONTRIBUTING.md#browser-engine-tests)). Pass names to run some rows only:

```sh
node scripts/screen-mutants.mjs second-policy guard-webrtc
```

Where two guards stop the same thing, the row removes both, because one alone changes nothing that a test can see: `guard-webrtc` and `guard-history` also remove the check in front of the publisher's script, `guard-links` and `guard-new-names` also remove the check at the end of the guard, `guard-checks-itself` weakens both checks of the guard, and `only-weft-page` also removes `frame-ancestors`.

**Measured on 2026-12-24:** all 48 rows were caught, in the engine or on the server in the last column.

| Row                   | What it protects                                                      | Measured in   |
| --------------------- | --------------------------------------------------------------------- | ------------- |
| `frame-policy`        | The policy of the frame's document allows no address.                 | Chromium      |
| `second-policy`       | Only inline scripts run, so a hash cannot let an external script in.  | Firefox       |
| `sandbox`             | The frame opens no tab and moves no page around it.                   | Chromium      |
| `own-origin`          | The frame has an origin of its own, with no cookie and no storage.    | Chromium      |
| `guard-webrtc`        | The guard takes WebRTC away.                                          | WebKit        |
| `guard-history`       | The guard takes the history functions away.                           | Firefox       |
| `guard-locked`        | What the guard took cannot be put back.                               | Chromium      |
| `guard-checks-itself` | The guard gives no `weft` when the browser left a way back.           | Chromium      |
| `proof-finished`      | The publisher's script does not start before the guard has finished.  | Chromium      |
| `proof-here`          | The publisher's script does not start in a document inside the frame. | Firefox       |
| `guard-links`         | The guard takes away the ways to write a link that connects.          | WebKit        |
| `guard-attribute`     | `setAttribute` cannot write the `rel` of a link.                      | WebKit        |
| `guard-new-names`     | The newer functions that read HTML go too.                            | WebKit        |
| `guard-nested`        | The frame cannot fill a document inside it.                           | Firefox       |
| `call-unsendable`     | A value that cannot be sent gives an answer.                          | Chromium      |
| `call-time`           | A call without an answer ends.                                        | Chromium      |
| `call-late`           | A call that is over never leaves, also when the port comes late.      | Chromium      |
| `call-end`            | The end of the view ends its calls.                                   | Chromium      |
| `guide-example`       | The example of the guide runs as a classic script.                    | Chromium      |
| `only-weft-frame`     | The document is not given to a tab.                                   | Chromium      |
| `only-weft-page`      | The document is not given to a frame of another site.                 | Chromium      |
| `screen-person`       | A person who may start nothing is refused before the files are read.  | PostgreSQL 19 |
| `screen-branch`       | A person without a branch gets no document.                           | PostgreSQL 19 |
| `screen-right`        | A right to something else is not a right to read contacts.            | PostgreSQL 19 |
| `screen-review`       | A restored copy under review gives no document.                       | PostgreSQL 19 |
| `one-rule`            | The context of a call asks the function that the document asks.       | PostgreSQL 19 |
| `rights-unchanged`    | The shared rule refuses nobody who had a right before.                | PostgreSQL 19 |
| `one-answer`          | Every refusal is the same answer.                                     | PostgreSQL 19 |
| `owner-reason`        | The owner sees that the files of a screen cannot be read.             | PostgreSQL 19 |
| `served-package`      | The document belongs to the package that was asked for.               | PostgreSQL 19 |
| `stored-digest`       | A stored file is compared with its digest at each read.               | PostgreSQL 19 |
| `restored-files`      | A version without its files does not come back.                       | PostgreSQL 19 |
| `enabled-files`       | A plugin with a changed file is not enabled.                          | PostgreSQL 19 |
| `unsigned-screens`    | A card without a signed package cannot have screens.                  | PostgreSQL 19 |
| `absent-file`         | A declared file is in the package.                                    | PostgreSQL 19 |
| `text-of-a-file`      | A file can be shown unchanged.                                        | PostgreSQL 19 |
| `price-amount`        | A new amount is saved only on the price that the person saw.          | PostgreSQL 19 |
| `price-restore`       | A price goes back on sale only as the person saw it.                  | PostgreSQL 19 |
| `price-withdraw`      | A price is withdrawn only as the person saw it.                       | PostgreSQL 19 |
| `price-link`          | A price is linked only as the person saw it.                          | PostgreSQL 19 |
| `price-state`         | A new amount does not put a withdrawn price back on sale.             | PostgreSQL 19 |
| `price-same`          | A second press of the same button says that nothing was saved.        | PostgreSQL 19 |
| `price-controls`      | The page offers a withdrawal only to who may withdraw.                | PostgreSQL 19 |
| `price-once`          | A price with an article is not offered for another one.               | PostgreSQL 19 |
| `card-operation`      | A screen names only interactive operations.                           | manifest      |
| `card-tab`            | The plugin has the tab that opens the screen.                         | manifest      |
| `card-twice`          | A screen id appears once.                                             | manifest      |
| `closing-tag`         | A file cannot end the element around it.                              | manifest      |
