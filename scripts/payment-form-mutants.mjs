#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Takes away one guard of the payment forms at a time and checks that a test notices
// (wiki/testing.md). It changes files of this checkout and puts them back, so run it where nobody
// else works. It needs no database.
//
//   node scripts/payment-form-mutants.mjs [row...]
import { runMutants } from "./run-mutants.mjs";

const FORM = "apps/web/app/vendite/quotes/payment-form.tsx";
const ACTIONS = "apps/web/app/vendite/quotes/actions.ts";
const PAGE = "apps/web/app/vendite/quotes/payments.tsx";
const test = ["apps/web", "unit", "test/payment-form.test.tsx"];

const IMPORTED = "keeps a refused payment of an imported order";
const REVERSAL = "keeps a refused reversal";
const NATIVE = "keeps a refused payment of a quote of Weft";
const PLAN = "asks for the date of the first instalment";
const COPY = "offers a copy for payment only";
const UNKNOWN = "reverses only the confirmation";
const SHARED = "when a second order shares the balance";
const LEDGER = "packages/core/src/payments.ts";
const PRINT = "packages/core/src/print.ts";
const PRINTED = "says the total, what was received and what is still due";
const print = ["packages/core", "unit", "test/print.test.ts"];
const REQUEST = "sends the same request again";
const CONFIRM = "asks what was paid in all";
const GONE = "when a colleague paid the rest";
const KEPT = "values[name] ?? defaultValue";
const CHOSEN = "defaultValue={values[name]}";
const LIST =
  '"operation amount paid paidOn means account movement reason count firstDue undated details"';

runMutants({
  "typed-imported": [[[FORM, KEPT, "defaultValue"]], test, IMPORTED],
  "typed-native": [[[FORM, KEPT, "defaultValue"]], test, NATIVE],
  "chosen-imported": [[[FORM, CHOSEN, ""]], test, REVERSAL],
  "chosen-native": [[[FORM, CHOSEN, ""]], test, NATIVE],
  "operation-native": [[[ACTIONS, LIST, LIST.replace("operation ", "")]], test, NATIVE],
  "reason-imported": [[[ACTIONS, LIST, LIST.replace(" reason", "")]], test, REVERSAL],
  open: [[[FORM, "forms.includes(refused)}", "false}"]], test, REVERSAL],
  focus: [[[FORM, "notice.current?.focus()", "undefined"]], test, IMPORTED],
  place: [[[FORM, "!forms.includes(state.refused)", "true"]], test, IMPORTED],
  gone: [[[FORM, "!forms.includes(state.refused)", "false"]], test, GONE],
  listed: [[[PAGE, '? ["receipt"]', "? []"]], test, IMPORTED],
  "listed-balance": [[[PAGE, '? ["confirmation"]', "? []"]], test, CONFIRM],
  "paid-kept": [[[ACTIONS, LIST, LIST.replace(" paid ", " ")]], test, CONFIRM],
  "receipt-closed": [
    [[PAGE, "editable && !verify && balance", "editable && balance"]],
    test,
    CONFIRM,
  ],
  "confirm-unknown": [[[PAGE, "verify && view.total !== null", "verify"]], test, UNKNOWN],
  "reverse-unknown": [[[PAGE, "editable && view.total !== null", "editable"]], test, UNKNOWN],
  "withdraw-own": [[[PAGE, "view.withdrawable && (", "view.editable && ("]], test, SHARED],
  "withdraw-page": [[[PAGE, "(shared || latest ===", "(latest ==="]], test, SHARED],
  "withdraw-shown": [[[PAGE, "(editable || confirmation)", "editable"]], test, SHARED],
  "withdraw-said": [[[PAGE, 't("payment.shared.confirmed")', '""']], test, SHARED],
  "withdraw-after": [
    [[PAGE, 't("payment.withdraw.shared", { orders: shared })', 't("payment.withdraw.then")']],
    test,
    SHARED,
  ],
  "withdraw-unknown": [
    [
      [
        PAGE,
        ": view.total !== null\n                        ?",
        ": true\n                        ?",
      ],
    ],
    test,
    UNKNOWN,
  ],
  "withdraw-verify": [[[PAGE, 't("payment.shared.verify")', '""']], test, SHARED],
  copy: [[[PAGE, "active.length && asksForPayment(view)", "active.length"]], test, COPY],
  "copy-paid": [[[LEDGER, "net).due > 0n", "net).due >= 0n"]], test, COPY],
  "copy-unknown": [[[LEDGER, "? net === 0n :", "? true :"]], test, COPY],
  "copy-verify": [[[LEDGER, ' || view.balance === "to_verify"', ""]], test, COPY],
  "copy-cancelled": [[[LEDGER, "view.cancelled || ", ""]], test, COPY],
  "copy-total": [[[PRINT, "total - input.received, true", "total, true"]], print, PRINTED],
  "copy-label": [[[PRINT, "label: paid.total, bold: false", "bold: false"]], print, PRINTED],
  undated: [[[ACTIONS, 'text(form, "undated") === "on" ? null : ', ""]], test, PLAN],
  empty: [[[ACTIONS, 'if (firstDue !== "") input', "input"]], test, PLAN],
  "undated-kept": [[[FORM, 'useState(values.undated === "on")', "useState(false)"]], test, PLAN],
  request: [[[FORM, "(mine && state.request) || request", "request"]], test, REQUEST],
  conflict: [[[ACTIONS, "request: taken ? undefined : ", "request: "]], test, REQUEST],
});
