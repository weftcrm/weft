// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import { type RefObject, useEffect, useRef, useState } from "react";
import { parseEuros } from "../../../lib/money";
import { type LineDiscount, lessPercent, lineAmount } from "../../../lib/quote-zero";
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

/**
 * A price that a person types. Zero asks for a confirmation, so that it is never a slip. The same
 * for a price that takes the total of the quote to zero.
 */
export function OwnPriceFields({
  label,
  hint,
  zero,
  required,
  error,
  total,
  asked = false,
}: {
  label: string;
  hint?: string;
  error?: string | undefined;
  zero: string;
  required: boolean;
  /** The line as it is, and its amount that leaves a total of zero, in minor units. */
  total?: LineDiscount & {
    readonly label: string;
    readonly left: string | undefined;
    readonly quantity: number;
  };
  /** The last save was refused for want of the confirmation. */
  asked?: boolean;
}) {
  const [free, setFree] = useState<"price" | "total" | null>(null);
  const place = useRef<HTMLDivElement>(null);
  useReset(place, () => setFree(null));
  return (
    <div
      ref={place}
      className="form"
      onChange={(event) => {
        const field = event.target;
        if (!(field instanceof HTMLInputElement) || field.name !== "own") return;
        const price = parseEuros(field.value);
        const left = total?.left;
        const empties =
          price !== null &&
          total !== undefined &&
          left !== undefined &&
          lineAmount(price, total.quantity, total) === BigInt(left);
        setFree(price === 0n ? "price" : empties ? "total" : null);
      }}
    >
      <Input
        name="own"
        label={label}
        hint={hint}
        error={error}
        autoComplete="off"
        inputMode="decimal"
        maxLength={13}
        required={required}
      />
      {free || asked ? (
        <label>
          <input type="checkbox" name="zero" required={free !== null} />{" "}
          {free === "price" ? zero : (total?.label ?? zero)}
        </label>
      ) : null}
    </div>
  );
}

/**
 * A discount in percent or in the currency of the quote, one of the two. With `round` also the
 * amount to pay that the person writes. An amount that becomes zero asks for a confirmation.
 */
export function DiscountFields({
  label,
  unit,
  currency,
  zero,
  bps = 0,
  minor,
  base,
  left,
  round,
  asked = false,
  error,
  payError,
}: {
  label: string;
  unit: string;
  currency: string;
  /** Without it there is nothing to confirm. */
  zero?: string;
  bps?: number;
  minor?: string | undefined;
  /** The amount that the discount is taken from, in minor units. */
  base?: string;
  /** What remains of it when the total is zero. Without it no discount here does that. */
  left?: string | undefined;
  round?: { readonly label: string; readonly hint: string; readonly value: string };
  /** The last save was refused for want of the confirmation. */
  asked?: boolean;
  error?: string | undefined;
  payError?: string | undefined;
}) {
  const [none, setNone] = useState(false);
  const place = useRef<HTMLDivElement>(null);
  useReset(place, () => setNone(false));
  const typed = (cents: bigint) => `${cents / 100n},${String(cents % 100n).padStart(2, "0")}`;
  return (
    <div
      ref={place}
      className="form"
      onChange={(event) => {
        const form = event.currentTarget.closest("form");
        if (!form) return;
        const fields = new FormData(form);
        const read = (name: string) => parseEuros(String(fields.get(name) ?? ""));
        const typed = read("discount") ?? 0n;
        const from = BigInt(base ?? 0);
        const rest = fields.get("unit") === "amount" ? from - typed : lessPercent(from, typed);
        setNone((left !== undefined && rest === BigInt(left)) || read("pay") === 0n);
      }}
    >
      <Input
        name="discount"
        label={label}
        error={error}
        autoComplete="off"
        inputMode="decimal"
        maxLength={13}
        required={false}
        placeholder="0"
        defaultValue={minor ? typed(BigInt(minor)) : bps ? typed(BigInt(bps)) : ""}
      />
      <Select
        name="unit"
        label={unit}
        defaultValue={minor ? "amount" : "percent"}
        options={[
          { value: "percent", label: "%" },
          { value: "amount", label: currency },
        ]}
      />
      {round ? (
        <Input
          name="pay"
          label={round.label}
          hint={round.hint}
          error={payError}
          autoComplete="off"
          inputMode="decimal"
          maxLength={13}
          required={false}
          defaultValue={round.value ? typed(BigInt(round.value)) : ""}
        />
      ) : null}
      {zero && (none || asked) ? (
        <label>
          <input type="checkbox" name="zero" required={none} /> {zero}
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
  currency,
  labels,
  errors = {},
}: {
  quoteId: string;
  orderId?: string | undefined;
  options: readonly { value: string; label: string }[];
  categories: readonly { value: string; label: string }[];
  prices: readonly {
    value: string;
    label: string;
    groups?: readonly { value: string; label: string }[];
  }[];
  textKinds: readonly string[];
  /** Where the choice of a free line starts. */
  taxIncluded: boolean;
  currency: string;
  labels: {
    kind: string;
    kindKey: string;
    custom?: string;
    size?: string;
    group?: string;
    price: string;
    category: string;
    discount: string;
    unit: string;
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
  /** What the last answer says beside a field. */
  errors?: { readonly [field in "price" | "discount" | "line"]?: string | undefined };
}) {
  const formRef = useRef<HTMLFormElement>(null);
  const first = options[0]?.value ?? "text";
  const [kind, setKind] = useState(first);
  const [selected, setSelected] = useState(prices[0]?.value);
  const [custom, setCustom] = useState(false);
  const groups = prices.find((p) => p.value === selected)?.groups ?? [];
  useReset(formRef, () => {
    setKind(first);
    setSelected(prices[0]?.value);
    setCustom(false);
  });
  // The browser may have kept another choice from before the page was drawn again.
  useEffect(() => {
    if (formRef.current) {
      const fields = new FormData(formRef.current);
      setKind(String(fields.get("kind") ?? ""));
      setSelected(String(fields.get("price") ?? prices[0]?.value ?? ""));
      setCustom(fields.has("custom"));
    }
  }, [prices]);
  const free = kind === "free";
  const priced = !free && kind !== "text" && !textKinds.includes(kind);

  return (
    <form
      ref={formRef}
      className="form"
      action={addQuoteLineAction}
      data-quick-submit=""
      onChange={(event) => {
        const fields = new FormData(event.currentTarget);
        const next = String(fields.get("kind") ?? "");
        const price = String(fields.get("price") ?? prices[0]?.value ?? "");
        setKind(next);
        setSelected(next === kind ? price : prices[0]?.value);
        setCustom(next === kind && price === selected && fields.has("custom"));
      }}
    >
      <input type="hidden" name="quote" value={quoteId} />
      {orderId ? <input type="hidden" name="order" value={orderId} /> : null}
      <Select name="kind" label={labels.kind} options={options} />
      {kind === "text" ? (
        <Input name="kindKey" label={labels.kindKey} autoComplete="off" maxLength={80} />
      ) : null}
      {priced && prices.length > 0 ? (
        <fieldset data-quote-price="">
          <div className="form">
            <Select name="price" label={labels.price} options={prices} required={false} />
            {groups.length > 0 && labels.custom && labels.group && labels.size && (
              <>
                <label className="field__label">
                  <input
                    type="checkbox"
                    name="custom"
                    checked={custom}
                    onChange={(event) => setCustom(event.target.checked)}
                  />{" "}
                  {labels.custom}
                </label>
                {custom && (
                  <>
                    <Select name="group" label={labels.group} options={groups} />
                    <Input
                      name="size"
                      label={labels.size}
                      autoComplete="off"
                      placeholder="95 × 62 cm"
                      maxLength={500}
                    />
                  </>
                )}
              </>
            )}
            <OwnPriceFields
              label={labels.own}
              hint={labels.ownHint}
              zero={labels.zero}
              required={false}
              error={errors.price}
            />
            {categories.length > 0 && (
              <Select name="category" label={labels.category} options={categories} />
            )}
            <DiscountFields
              label={labels.discount}
              unit={labels.unit}
              currency={currency}
              error={errors.discount}
            />
          </div>
        </fieldset>
      ) : null}
      {free ? (
        <fieldset data-quote-price="">
          <div className="form">
            <OwnPriceFields label={labels.free} zero={labels.zero} required error={errors.price} />
            {categories.length === 0 ? (
              <input type="hidden" name="tax" value="included" />
            ) : (
              <Select
                name="tax"
                label={labels.tax}
                defaultValue={taxIncluded ? "included" : "excluded"}
                options={[
                  { value: "included", label: labels.included },
                  { value: "excluded", label: labels.excluded },
                ]}
              />
            )}
            {categories.length > 0 && (
              <Select name="category" label={labels.category} options={categories} />
            )}
          </div>
        </fieldset>
      ) : null}
      <Input
        name="body"
        label={labels.text}
        error={errors.line}
        autoComplete="off"
        maxLength={500}
      />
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
