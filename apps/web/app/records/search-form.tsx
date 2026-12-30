// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import Form from "next/form";
import { type ReactNode, useEffect, useRef } from "react";
import { Input } from "../../ui/input";

/** The search of a list. It keeps what was typed in the form of the same page. */
export function SearchForm({
  label,
  submit,
  text,
  hidden,
  children,
}: {
  label: string;
  submit: string;
  text: string;
  hidden: Readonly<Record<string, string>>;
  children?: ReactNode;
}) {
  const form = useRef<HTMLFormElement>(null);
  // The page can change its list without a new search. The field says what the list shows.
  useEffect(() => {
    const input = form.current?.elements.namedItem("q");
    if (input instanceof HTMLInputElement) input.value = text;
  }, [text]);
  return (
    <Form className="form form--inline" action="/records" scroll={false} role="search" ref={form}>
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {children}
      <Input
        name="q"
        type="search"
        label={label}
        autoComplete="off"
        maxLength={200}
        defaultValue={text}
        required={false}
      />
      <button className="button" type="submit">
        {submit}
      </button>
    </Form>
  );
}
