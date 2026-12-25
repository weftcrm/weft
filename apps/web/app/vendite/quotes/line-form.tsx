// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { type RefObject, useEffect, useRef, useState } from "react";
import { parseEuros } from "../../../lib/money";
import { Input, Select } from "../../../ui/input";
import { Submit } from "../../../ui/submit";
import { addQuoteLineAction } from "./actions";

/** After a save React empties the form, and no field says that it changed. */
function useReset(place: RefObject<HTMLElement | null>, back: () => void) {
  const latest = useRef(back);
  latest.current = back;
  useEffect(() => {
    const form = place.current?.closest("form");
    const reset = () => latest.current();
    form?.addEventListener("reset", reset);
    return () => form?.removeEventListener("reset", reset);
  }, [place]);
}

/** A price that a person types. Zero asks for a confirmation, so that it is never a slip. */
export function OwnPriceFields({
  label,
  hint,
  zero,
  required,
}: {
  label: string;
  hint?: string;
  zero: string;
  required: boolean;
}) {
  const [free, setFree] = useState(false);
  const place = useRef<HTMLDivElement>(null);
  useReset(place, () => setFree(false));
  return (
    <div
      ref={place}
      className="form"
      onChange={(event) => {
        const field = event.target;
        if (field instanceof HTMLInputElement && field.name === "own")
          setFree(parseEuros(field.value) === 0n);
      }}
    >
      <Input
        name="own"
        label={label}
        hint={hint}
        autoComplete="off"
        inputMode="decimal"
        maxLength={13}
        required={required}
      />
      {free ? (
        <label>
          <input type="checkbox" name="zero" required /> {zero}
        </label>
      ) : null}
    </div>
  );
}

/** The add-line form. A text kind, including the free-text sentinel, has no price. */
export function QuoteLineForm({
  quoteId,
  orderId,
  options,
  prices,
  categories,
  textKinds,
  taxIncluded,
  labels,
}: {
  quoteId: string;
  orderId?: string | undefined;
  options: readonly { value: string; label: string }[];
  categories: readonly { value: string; label: string }[];
  prices: readonly { value: string; label: string }[];
  textKinds: readonly string[];
  /** Where the choice of a free line starts. */
  taxIncluded: boolean;
  labels: {
    kind: string;
    kindKey: string;
    price: string;
    category: string;
    discount: string;
    own: string;
    ownHint: string;
    free: string;
    tax: string;
    included: string;
    excluded: string;
    zero: string;
    text: string;
    quantity: string;
    add: string;
  };
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const first = options[0]?.value ?? "text";
  const [kind, setKind] = useState(first);
  useReset(formRef, () => setKind(first));
  // The browser may have kept another choice from before the page was drawn again.
  useEffect(() => {
    if (formRef.current) setKind(String(new FormData(formRef.current).get("kind") ?? ""));
  }, []);
  const free = kind === "free";
  const priced = !free && kind !== "text" && !textKinds.includes(kind);

  return (
    <form
      ref={formRef}
      className="form"
      action={addQuoteLineAction}
      data-quick-submit=""
      onChange={(event) => setKind(String(new FormData(event.currentTarget).get("kind") ?? ""))}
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
      {priced && prices.length > 0 ? (
        <fieldset data-quote-price="">
          <div className="form">
            <Select name="price" label={labels.price} options={prices} required={false} />
            <OwnPriceFields
              label={labels.own}
              hint={labels.ownHint}
              zero={labels.zero}
              required={false}
            />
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
      {free ? (
        <fieldset data-quote-price="">
          <div className="form">
            <OwnPriceFields label={labels.free} zero={labels.zero} required />
            <Select
              name="tax"
              label={labels.tax}
              defaultValue={taxIncluded ? "included" : "excluded"}
              options={[
                { value: "included", label: labels.included },
                { value: "excluded", label: labels.excluded },
              ]}
            />
            <Select name="category" label={labels.category} options={categories} />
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
