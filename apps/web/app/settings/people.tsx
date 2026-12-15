// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import { type ReactNode, useState } from "react";
import { Icon } from "../../ui/icon";

function fold(text: string) {
  return text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
}

/** Search only the names and addresses already visible in the list. Keep
 * each server-rendered form mounted so filtering preserves unsaved choices. */
export function People({
  rows,
  label,
  empty,
}: {
  rows: readonly { id: string; text: string; content: ReactNode }[];
  label: string;
  empty: string;
}) {
  const [query, setQuery] = useState("");
  const term = fold(query.trim());
  const matches = rows.map((row) => fold(row.text).includes(term));
  const count = matches.filter(Boolean).length;
  return (
    <>
      {rows.length > 1 && rows.some((row) => row.text) ? (
        <div className="team__filter">
          <Icon name="search" size={16} />
          <input
            type="search"
            className="field__input"
            aria-label={label}
            placeholder={label}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing && query) {
                event.preventDefault();
                setQuery("");
              }
            }}
          />
          <span role="status">{count ? `${count} / ${rows.length}` : empty}</span>
        </div>
      ) : null}
      <ul className="team__list" data-team="people">
        {rows.map(({ id, content }, index) => (
          <li className="team__person" key={id} data-person={id} hidden={!matches[index]}>
            {content}
          </li>
        ))}
      </ul>
    </>
  );
}
