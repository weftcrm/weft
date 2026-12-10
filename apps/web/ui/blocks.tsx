// SPDX-License-Identifier: AGPL-3.0-only
// The core's drawing of the plugin-ui building blocks. Blocks are data; the
// look comes only from the core's stylesheet (app/globals.css).
import type { Block, ButtonBlock, FieldBlock, ListBlock } from "@weft/plugin-ui";
import { useId } from "react";
import type { MessageKey, Translate } from "../i18n/translate";

type Props<B> = { block: B; t: Translate };

export function Blocks({ blocks, t }: { blocks: readonly Block<MessageKey>[]; t: Translate }) {
  return blocks.map((block, index) => (
    // Blocks are a fixed sequence for one render, so the position is a stable key.
    // biome-ignore lint/suspicious/noArrayIndexKey: see above.
    <BlockView key={index} block={block} t={t} />
  ));
}

export function BlockView({ block, t }: Props<Block<MessageKey>>) {
  switch (block.component) {
    case "button":
      return <ButtonView block={block} t={t} />;
    case "list":
      return <ListView block={block} t={t} />;
    case "field":
      return <FieldView block={block} t={t} />;
    default: {
      const unknownBlock: never = block;
      throw new Error(`unknown building block: ${JSON.stringify(unknownBlock)}`);
    }
  }
}

function ButtonView({ block, t }: Props<ButtonBlock<MessageKey>>) {
  return (
    <button
      type={block.submit ? "submit" : "button"}
      className={`button button--${block.variant ?? "secondary"}`}
    >
      {t(block.label)}
    </button>
  );
}

function ListView({ block, t }: Props<ListBlock<MessageKey>>) {
  if (block.items.length === 0) return <p className="list list--empty">{t(block.empty)}</p>;
  return (
    <ul className="list" aria-label={t(block.label)}>
      {block.items.map((item) => (
        <li key={item.id} className="list__item">
          <span className="list__title">{item.title}</span>
          {item.detail === undefined ? null : <span className="list__detail">{item.detail}</span>}
        </li>
      ))}
    </ul>
  );
}

function FieldView({ block, t }: Props<FieldBlock<MessageKey>>) {
  // A form name may repeat across forms on one page, so the element ids come
  // from React and are unique per rendered field.
  const id = useId();
  const hintId = `${id}hint`;
  const common = {
    id,
    name: block.name,
    className: "field__input",
    required: block.required === true,
    "aria-describedby": block.hint === undefined ? undefined : hintId,
    defaultValue: block.value,
  };
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {t(block.label)}
      </label>
      {block.input === "text" ? (
        <input {...common} type="text" />
      ) : (
        <select {...common}>
          {block.options.map((option) => (
            <option key={option.value} value={option.value}>
              {t(option.label)}
            </option>
          ))}
        </select>
      )}
      {block.hint === undefined ? null : (
        <p className="field__hint" id={hintId}>
          {t(block.hint)}
        </p>
      )}
    </div>
  );
}
