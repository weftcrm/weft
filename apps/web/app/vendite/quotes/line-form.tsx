// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { useEffect, useRef } from "react";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { addQuoteLineAction } from "./actions";

/** The add-line form. A text kind, including the free-text sentinel, hides the price. */
export function QuoteLineForm({
  quoteId,
  orderId,
  options,
  prices,
  categories,
  textKinds,
  labels,
}: {
  quoteId: string;
  orderId?: string | undefined;
  options: readonly { value: string; label: string }[];
  categories: readonly { value: string; label: string }[];
  prices: readonly { value: string; label: string }[];
  textKinds: readonly string[];
  labels: {
    kind: string;
    kindKey: string;
    price: string;
    category: string;
    discount: string;
    text: string;
    quantity: string;
    add: string;
  };
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const textKindsKey = textKinds.join("\n");

  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    const text = new Set(["text", ...textKindsKey.split("\n").filter((key) => key !== "")]);
    const kind = new FormData(form).get("kind");
    const field = form.querySelector("[data-quote-price]");

    const hide = typeof kind === "string" && text.has(kind);
    if (field instanceof HTMLElement) field.hidden = hide;
    if (field instanceof HTMLFieldSetElement) field.disabled = hide;
  }, [textKindsKey]);

  return (
    <form
      ref={formRef}
      className="form"
      action={addQuoteLineAction}
      data-quick-submit=""
      onChange={(event) => {
        const form = event.currentTarget;
        const text = new Set(["text", ...textKinds]);
        const kind = new FormData(form).get("kind");
        const field = form.querySelector("[data-quote-price]");

        const hide = typeof kind === "string" && text.has(kind);
        if (field instanceof HTMLElement) field.hidden = hide;
        if (field instanceof HTMLFieldSetElement) field.disabled = hide;
      }}
    >
      <input type="hidden" name="quote" value={quoteId} />
      {orderId ? <input type="hidden" name="order" value={orderId} /> : null}
      <Select name="kind" label={labels.kind} options={options} />
      <Input
        name="kindKey"
        label={labels.kindKey}
        autoComplete="off"
        maxLength={80}
        required={false}
      />
      {prices.length > 0 ? (
        <fieldset data-quote-price="">
          <div className="form">
            <Select name="price" label={labels.price} options={prices} required={false} />
            <Select name="category" label={labels.category} options={categories} />
            <Input
              name="discount"
              label={labels.discount}
              autoComplete="off"
              inputMode="decimal"
              maxLength={6}
              required={false}
              placeholder="0"
            />
          </div>
        </fieldset>
      ) : null}
      <Input name="body" label={labels.text} autoComplete="off" maxLength={500} />
      <Input
        name="quantity"
        label={labels.quantity}
        type="number"
        autoComplete="off"
        inputMode="numeric"
        min={1}
        max={9999}
        defaultValue="1"
      />
      <Submit label={labels.add} primary />
    </form>
  );
}
