# Plugin screen guards

Each row of [`screen-mutants.mjs`](../scripts/screen-mutants.mjs) takes one guard of the [plugin screens](decisions.md#a-plugin-draws-a-full-page-in-a-frame-that-weft-does-not-trust) away and runs the tests that must notice. The runner first checks that those tests pass with the guard in place. A row counts as caught only when a test ran and failed.

The runner changes files of the checkout and puts them back, so run it where nobody else works. It needs `DATABASE_URL` and the three browsers ([how to install them](../CONTRIBUTING.md#browser-engine-tests)). Pass names to run some rows only:

```sh
node scripts/screen-mutants.mjs second-policy guard-webrtc
```

The attribute `sandbox` of the frame repeats the header, and the tests also run without the attribute: `sandbox` and `own-origin` change the header alone. Where two guards stop the same thing, the row removes both, because one alone changes nothing that a test can see: `guard-webrtc` and `guard-history` also remove the check in front of the publisher's script, `guard-links` and `guard-new-names` also remove the check at the end of the guard, `guard-checks-itself` weakens both checks of the guard, and `only-weft-page` also removes `frame-ancestors`.

**Measured on 2026-12-24:** all 156 rows were caught, in the engine or on the server in the last column. After the proposals and the second contact came together in one page, the 47 rows that change that page or its script were run again. The ten `key-*` rows and `offer-forgotten` came on 2026-12-25 and were caught too, those of the server on PostgreSQL 18 and 19. On macOS the WebKit rows need an unlocked screen: WebKit draws no frame behind a locked one.

| Row                   | What it protects                                                      | Measured in   |
| --------------------- | --------------------------------------------------------------------- | ------------- |
| `frame-policy`        | The policy of the frame's document allows no address.                 | Chromium      |
| `second-policy`       | Only inline scripts run, so a hash cannot let an external script in.  | Firefox       |
| `frame-address`       | Weft's page lets its frame load one address.                          | WebKit        |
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
| `cover-until-ready`   | The frame is hidden until a guarded document answers.                 | Chromium      |
| `close-without-ready` | A frame that never answers is closed.                                 | Chromium      |
| `one-document`        | A second document in the frame closes the view.                       | Chromium      |
| `message-budget`      | More than 60 messages in 10 seconds close the view, pongs included.   | Chromium      |
| `message-form`        | A message with one more field closes the view.                        | Chromium      |
| `silent-frame`        | A frame that stops answering is closed.                               | Chromium      |
| `interrupted`         | A view that ended with its tab does not open by itself.               | Chromium      |
| `own-operations`      | The page passes on only the operations of the screen.                 | Chromium      |
| `contact-of-the-page` | The page chooses the contact.                                         | Chromium      |
| `same-key`            | A repeated write keeps its key.                                       | Chromium      |
| `one-call`            | One call runs at a time.                                              | Chromium      |
| `call-budget`         | 30 calls a minute.                                                    | Chromium      |
| `proposal-fields`     | A proposed line has only fields of the signed card.                   | Chromium      |
| `proposal-values`     | A proposed line has only values of the signed card.                   | Chromium      |
| `proposal-shape`      | A proposed line has a kind and data, and nothing beside them.         | Chromium      |
| `proposal-count`      | A proposal has at most 8 lines.                                       | Chromium      |
| `refusal-closes`      | A refused check closes the view.                                      | Chromium      |
| `two-minutes`         | Two minutes without an answer close the view.                         | Chromium      |
| `weak-network`        | One failed check does not close the view.                             | Chromium      |
| `cover-after-sleep`   | After a sleep the view is covered until the rights are confirmed.     | Chromium      |
| `check-after-return`  | A check from before the return does not uncover the view.             | Chromium      |
| `ready-after-return`  | A frame that is ready after the return stays covered.                 | Chromium      |
| `shared-screen`       | **Shared screen** takes the name out of the document.                 | Chromium      |
| `name-at-opening`     | A screen opens without the name.                                      | Chromium      |
| `late-name`           | **Shared screen** stops the name that is still on its way.            | Chromium      |
| `older-period`        | An answer from before a close, a return or a press counts no more.    | WebKit        |
| `gate`                | No call leaves after a return before a good check.                    | Chromium      |
| `after-the-end`       | Nothing leaves after the end, also not the next try of a call.        | Chromium      |
| `joined-checks`       | Quick returns end in one last check.                                  | Chromium      |
| `second-names`        | The window of the second contact opens without names.                 | Chromium      |
| `second-suggested`    | A linked contact is suggested and never selected.                     | Chromium      |
| `second-answer`       | The frame hears that a contact was chosen, and not which one.         | Chromium      |
| `second-argument`     | A wrong third argument does not become a call for the first contact.  | Chromium      |
| `second-names-both`   | Each call names both contacts to the server.                          | Chromium      |
| `second-insists`      | A script cannot keep the window in front of the person.               | Chromium      |
| `second-lost`         | A lost right on the second contact empties its place.                 | Chromium      |
| `second-fixed`        | Nobody else takes a place that became empty.                          | Chromium      |
| `second-late`         | A call of an empty place gives nothing back.                          | Chromium      |
| `second-list-hidden`  | **Shared screen**, a return and a close take the names away.          | Chromium      |
| `second-keyboard`     | A script that takes the keyboard from the window ends the screen.     | WebKit        |
| `second-list-card`    | Only a screen for two gets the list of contacts.                      | Chromium      |
| `second-list-right`   | The right on the first contact comes before the list.                 | Chromium      |
| `second-right`        | The page asks for the right on the second contact.                    | PostgreSQL 19 |
| `second-card`         | The card decides whether the page has a second place.                 | PostgreSQL 19 |
| `second-call-card`    | The card decides whether a call can name another contact.             | PostgreSQL 19 |
| `second-call-right`   | A call needs the right on both contacts before it starts.             | PostgreSQL 19 |
| `second-save-right`   | A call needs the right on both contacts before it saves.              | PostgreSQL 19 |
| `second-number`       | The card takes only the number two.                                   | manifest      |
| `name-in-title`       | No title holds the name.                                              | Chromium      |
| `password-note`       | The bar says that Weft asks for no password.                          | Chromium      |
| `only-weft-frame`     | The document is not given to a tab.                                   | Chromium      |
| `only-weft-page`      | The document is not given to a frame of another site.                 | Chromium      |
| `wait-when-busy`      | Opening waits for a short lock of the same person.                    | Chromium      |
| `check-origin`        | The check answers no page of another site.                            | Chromium      |
| `check-package`       | The check compares the package that is open.                          | Chromium      |
| `screen-person`       | A person who may start nothing is refused before the files are read.  | PostgreSQL 19 |
| `screen-branch`       | A person without a branch gets no document.                           | PostgreSQL 19 |
| `screen-right`        | A right to something else is not a right to read contacts.            | PostgreSQL 19 |
| `screen-review`       | A restored copy under review gives no document.                       | PostgreSQL 19 |
| `one-rule`            | The context of a call asks the function that the document asks.       | PostgreSQL 19 |
| `rights-unchanged`    | The shared rule refuses nobody who had a right before.                | PostgreSQL 19 |
| `one-answer`          | Every refusal is the same answer.                                     | PostgreSQL 19 |
| `owner-reason`        | The owner sees that the files of a screen cannot be read.             | PostgreSQL 19 |
| `offer-turn`          | A proposal waits for its turn, as a call does.                        | Chromium      |
| `offer-answer`        | The screen learns the status of a proposal and not the reason.        | Chromium      |
| `offer-period`        | An old proposal opens no page after **Shared screen** or a return.    | Chromium      |
| `offer-gate`          | No proposal leaves after a return before a good check.                | Chromium      |
| `offer-note`          | The reason stays in the bar when Weft asks about the rights again.    | Chromium      |
| `offer-origin`        | Only a page of Weft sends a proposal.                                 | PostgreSQL 19 |
| `offer-kinds`         | A screen proposes only the kinds of line of its own card.             | PostgreSQL 19 |
| `offer-refused`       | A line that cannot be saved opens no page.                            | PostgreSQL 19 |
| `offer-form`          | The server takes a kind and data, and nothing beside them.            | PostgreSQL 19 |
| `offer-size`          | A proposal has at most 4,000 characters.                              | PostgreSQL 19 |
| `offer-reopened`      | The address of a saved proposal says where its lines are.             | PostgreSQL 19 |
| `offer-first`         | The link to the quote stays when nobody can add lines any more.       | PostgreSQL 19 |
| `offer-letters`       | One identifier in capital and small letters is one proposal.          | PostgreSQL 19 |
| `offer-waits`         | A changed summary waits for the person.                               | PostgreSQL 19 |
| `offer-twice`         | The same proposal is saved once, and the answer says where.           | PostgreSQL 19 |
| `offer-total`         | A save needs the total of the whole quote that the page showed.       | PostgreSQL 19 |
| `offer-forgotten`     | A proposal is found after the history has forgotten its lines.        | PostgreSQL 19 |
| `key-form`            | The key of a proposal has one form, and nothing beside it.            | Chromium      |
| `key-argument`        | An empty second argument is not a proposal without a key.             | Chromium      |
| `key-closed`          | Weft's page checks the key again and closes for a wrong one.          | Chromium      |
| `key-checks`          | An answer about a key is no reason to ask about the rights again.     | Chromium      |
| `key-body`            | The server takes a key only as a UUID.                                | PostgreSQL 19 |
| `key-known`           | A screen hears of keys only when the database knows them.             | PostgreSQL 19 |
| `key-different`       | Other lines of a key open nothing by themselves.                      | PostgreSQL 19 |
| `key-open`            | The screen can ask for the quote with other lines.                    | PostgreSQL 19 |
| `key-plugin`          | The key of one plugin says nothing about another.                     | PostgreSQL 19 |
| `key-letters`         | One key in capital and small letters is one key.                      | PostgreSQL 19 |
| `published-tab`       | A tab whose job cannot run shows only the links of its screens.       | PostgreSQL 19 |
| `served-package`      | The document and the check belong to the package that was asked for.  | PostgreSQL 19 |
| `contact-opening`     | Without the contact, the opening and the check say one thing.         | PostgreSQL 19 |
| `contact-call`        | Without the contact, a call says one thing.                           | PostgreSQL 19 |
| `contact-lost`        | A contact lost during a call hides why the plugin stopped too.        | PostgreSQL 19 |
| `saved-step`          | A save that outlives its page leaves its key for the next question.   | PostgreSQL 19 |
| `screen-contact`      | The person may open this contact with this plugin.                    | PostgreSQL 19 |
| `call-package`        | A call from an older package is refused.                              | PostgreSQL 19 |
| `call-operation`      | A call names an operation of its screen.                              | PostgreSQL 19 |
| `call-screen`         | A call names a screen of the live package.                            | PostgreSQL 19 |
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
| `import-origin`       | Only a page of Weft sends a file of prices.                           | PostgreSQL 19 |
| `import-unread`       | No byte of a file is read while Sales or the tax regime is not ready. | PostgreSQL 19 |
| `import-body`         | The server stops reading a body that is too large.                    | PostgreSQL 19 |
| `import-right`        | Who may not read and add prices sends no file.                        | PostgreSQL 19 |
| `import-sales`        | No import while Sales is off.                                         | PostgreSQL 19 |
| `import-regime`       | No import before the tax regime is verified.                          | PostgreSQL 19 |
| `import-digest`       | A confirmation is for the file and the prices of its exam.            | PostgreSQL 19 |
| `import-lock`         | Two confirmations wait for each other.                                | PostgreSQL 19 |
| `import-again`        | The exam is repeated under the lock of the save.                      | PostgreSQL 19 |
| `import-trace`        | The second of two confirmations says that the prices are there.       | PostgreSQL 19 |
| `import-barrier`      | The save asks again whether Sales is on.                              | PostgreSQL 19 |
| `import-waited`       | The save asks again after the wait for the lock.                      | PostgreSQL 19 |
| `import-kept`         | The save asks again when the last row is written.                     | PostgreSQL 19 |
| `import-read`         | Who may not read the prices is not told that all is new.              | PostgreSQL 19 |
| `import-proof`        | The session and the rights are proved before an answer.               | PostgreSQL 19 |
| `import-session`      | A lost session or right gets an empty 403.                            | PostgreSQL 19 |
| `import-viewer`       | The session is of the person who asks.                                | PostgreSQL 19 |
| `import-busy`         | A long wait for the lock says that the server is busy.                | PostgreSQL 19 |
| `import-pool`         | So does a long wait for a connection.                                 | PostgreSQL 19 |
| `import-number`       | A number that Weft would round is refused.                            | unit test     |
| `import-unseen`       | A name with a hidden character is refused.                            | unit test     |
| `import-whole`        | One refused row refuses the file.                                     | PostgreSQL 19 |
| `import-amount`       | Another amount than the one in Sales is refused.                      | unit test     |
| `import-withdrawn`    | A withdrawn price gets no article.                                    | unit test     |
| `import-article`      | An article that the plugin does not know is refused.                  | unit test     |
| `import-link`         | Who may not link a price imports no article.                          | unit test     |
| `import-closed`       | The file has only its own fields.                                     | unit test     |
| `import-rows`         | A file has at most 100 prices.                                        | unit test     |
| `import-bytes`        | A file has at most 64 KB.                                             | unit test     |
| `card-operation`      | A screen names only interactive operations.                           | manifest      |
| `card-tab`            | The plugin has the tab that opens the screen.                         | manifest      |
| `card-twice`          | A screen id appears once.                                             | manifest      |
| `closing-tag`         | A file cannot end the element around it.                              | manifest      |
| `theme-mode`          | The person chooses the mode, and not the device.                      | Chromium      |
| `theme-device`        | A person who follows the device sees it change.                       | WebKit        |
| `theme-frozen`        | A listener cannot change the theme of the next one.                   | Firefox       |
| `theme-follows`       | An open screen follows a new theme.                                   | Chromium      |
| `theme-kept`          | An answer without a theme leaves the present one.                     | Chromium      |
| `theme-size`          | The sample screen grows with the text size of the company.            | Chromium      |
| `theme-bar-row`       | Larger words take a second row of a wide bar, and none is cut.        | Chromium      |
| `theme-font-list`     | The address of the font gives the four fonts and no other file.       | PostgreSQL 19 |
| `theme-font-person`   | Only a person who signed in gets a font.                              | PostgreSQL 19 |
| `theme-names`         | A style reads only the names that Weft gives.                         | manifest      |
| `theme-set`           | A style cannot set a name of Weft.                                    | manifest      |
| `theme-copy`          | A document keeps the look that it was made with.                      | PostgreSQL 19 |
| `theme-paper`         | A document has the light colours, whoever makes it.                   | PostgreSQL 19 |
| `theme-white`         | The document stays light under a dark bar.                            | Chromium      |
| `theme-bar-font`      | The bar keeps its font when the document is built.                    | WebKit        |
| `scene-opener`        | The second window drops its way to the first before it has a frame.   | Chromium      |
| `scene-storage`       | The second window keeps no copy of the address of the contact.        | Chromium      |
| `scene-asks`          | The script asks for nothing in the second window.                     | Chromium      |
| `scene-form`          | A scene has only the closed values of the signed card.                | Chromium      |
| `scene-size`          | A scene has at most 64 KiB.                                           | Chromium      |
| `scene-wrong`         | A wrong scene empties the window and does not leave the old one.      | Chromium      |
| `scene-blank`         | An empty window has a new frame, not the old one without a scene.     | Chromium      |
| `scene-slider`        | About three scenes a second leave.                                    | Chromium      |
| `scene-end`           | The second window closes with the screen.                             | Chromium      |
| `scene-silent`        | Without the first window the picture goes.                            | Chromium      |
| `scene-gone`          | A long silence closes the window.                                     | Chromium      |
| `scene-hidden`        | The picture is paused while nobody sees the first window.             | Chromium      |
| `scene-unchecked`     | The picture is paused until a good check.                             | Chromium      |
| `scene-waits`         | No new scene leaves during a pause.                                   | Chromium      |
| `scene-second-lost`   | The loss of the second contact empties the window.                    | Chromium      |
| `scene-older`         | A scene from before that loss is thrown away.                         | Chromium      |
| `scene-messages`      | Any other message of the frame ends the second window.                | Chromium      |
| `scene-source`        | A frame cannot pass for the second window.                            | Chromium      |
| `scene-same-form`     | The browser reads a scene as the server reads an operation.           | unit test     |
| `scene-text`          | Every text of a scene comes from a list.                              | manifest      |
| `scene-fields`        | A scene has at least one field.                                       | manifest      |
| `left-mark`           | An ordinary leave takes the mark of the open screen away.             | Firefox       |
| `slow-mark`           | The mark stays away while the next page is slow to come.              | Firefox       |
| `stayed-mark`         | The mark comes back when the page stays after all.                    | Chromium      |
| `consent-first`       | The script hears `opened` before Weft asks about the person.          | Chromium      |
| `consent-covers`      | The frame is not drawn under the card.                                | Chromium      |
| `consent-one-card`    | One card at a time.                                                   | Chromium      |
| `consent-propose`     | A proposal does not take the page away under the card.                | Chromium      |
| `consent-window`      | The window of the second contact does not open under the card.        | Chromium      |
| `consent-empty`       | A closed card keeps neither the question nor the code.                | Chromium      |
| `consent-which`       | The card is the same after a yes and after a no.                      | Chromium      |
| `consent-change`      | Someone who has answered is asked again only after one more press.    | Chromium      |
| `consent-insists`     | A script that insists does not keep the card in front of the person.  | Chromium      |
| `consent-close`       | The script does not take the card away.                               | Chromium      |
| `consent-offline`     | No card opens without the connection.                                 | Chromium      |
| `consent-purpose`     | The page takes only a question that the card names.                   | Chromium      |
| `consent-no-second`   | A question about nobody opens no card.                                | Chromium      |
| `consent-second-lost` | The card goes with the second contact.                                | Chromium      |
| `consent-forgets`     | The names of the relatives go at the next press.                      | Chromium      |
| `consent-guardian`    | A guardian is a choice only for a person who may send it to one.      | Chromium      |
| `consent-choosing`    | No card opens over the window of the second contact.                  | Chromium      |
| `consent-proposing`   | No card opens while a proposal can open another page.                 | Chromium      |
| `consent-late`        | A late answer finds no closed card to write in.                       | Chromium      |
| `consent-keyboard`    | A script that takes the keyboard from a date ends the screen.         | Chromium      |
| `consent-named`       | The server too takes only a question that the card names.             | Chromium      |
| `consent-may-ask`     | Only a person who may ask from the contact sees the question.         | Chromium      |
| `consent-closed-form` | The server takes a closed form.                                       | Chromium      |
| `consent-reference`   | A screen names only questions of its own card.                        | manifest      |
| `consent-summary`     | The owner reads which questions a screen can open.                    | manifest      |

The rows that begin with `price-` belong to the page of the price lists and use the same script. All eight were caught on 2026-12-24.

The rows that begin with `theme-` are about the look of the company in the screens and in the [personal documents](decisions.md#a-personal-document-is-a-checked-tree-that-never-changes). All fifteen were caught on 2026-12-25.

The rows that begin with `scene-` are about the [second window](decisions.md#a-plugin-draws-a-full-page-in-a-frame-that-weft-does-not-trust). All 21 were caught on 2026-12-25. The 70 older rows that change the page, its script or the frame were run again with it. One survived the first time, `guard-history`: its test could read the length of the history after the attack. The test now reads it first.

The rows that begin with `consent-`, and `left-mark`, `stayed-mark` and `slow-mark`, came with the card of a [consent question](decisions.md#a-plugin-draws-a-full-page-in-a-frame-that-weft-does-not-trust). All 28 were caught on 2026-12-25. `consent-may-ask` survived the first time: the person of its test could not see the question on the page of the contact either. That person now reads the notes, and sees it there.
