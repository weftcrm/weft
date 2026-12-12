// SPDX-License-Identifier: AGPL-3.0-only
// The core's drawing of the plugin-ui building blocks. Blocks are data; the
// look comes only from the core's stylesheet (app/globals.css).
import type { Block, ButtonBlock, FieldBlock, ListBlock } from "@weft/plugin-ui";
import { useId } from "react";

type Props<B, K extends string> = { block: B; t: (key: K) => string; passive?: boolean };

export function Blocks<K extends string>({
  blocks,
  t,
  passive,
}: {
  blocks: readonly Block<K>[];
  t: (key: K) => string;
  passive?: boolean;
}) {
  return blocks.map((block, index) => (
    // Blocks are a fixed sequence for one render, so the position is a stable key.
    // biome-ignore lint/suspicious/noArrayIndexKey: see above.
    <BlockView key={index} block={block} t={t} passive={passive ?? false} />
  ));
}

export function BlockView<K extends string>({ block, t, passive }: Props<Block<K>, K>) {
  switch (block.component) {
    case "button":
      return <ButtonView block={block} t={t} passive={passive ?? false} />;
    case "list":
      return <ListView block={block} t={t} passive={passive ?? false} />;
    case "field":
      return <FieldView block={block} t={t} passive={passive ?? false} />;
    default: {
      const unknownBlock: never = block;
      throw new Error(`unknown building block: ${JSON.stringify(unknownBlock)}`);
    }
  }
}

function ButtonView<K extends string>({ block, t, passive }: Props<ButtonBlock<K>, K>) {
  return (
    <button
      type={!passive && block.submit ? "submit" : "button"}
      disabled={passive}
      className={`button button--${block.variant ?? "secondary"}`}
    >
      {passive ? <bdi>{t(block.label)}</bdi> : t(block.label)}
    </button>
  );
}

function ListView<K extends string>({ block, t, passive }: Props<ListBlock<K>, K>) {
  if (block.items.length === 0)
    return (
      <p className="list list--empty" dir={passive ? "auto" : undefined}>
        {t(block.empty)}
      </p>
    );
  return (
    <ul className="list" aria-label={t(block.label)}>
      {block.items.map((item) => (
        <li key={item.id} className="list__item">
          <span className="list__title">{passive ? <bdi>{item.title}</bdi> : item.title}</span>
          {item.detail === undefined ? null : (
            <span className="list__detail">{passive ? <bdi>{item.detail}</bdi> : item.detail}</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function FieldView<K extends string>({ block, t, passive }: Props<FieldBlock<K>, K>) {
  // A form name may repeat across forms on one page, so the element ids come
  // from React and are unique per rendered field.
  const id = useId();
  const hintId = `${id}hint`;
  const common = {
    id,
    name: passive ? undefined : block.name,
    disabled: passive,
    dir: passive ? ("auto" as const) : undefined,
    className: "field__input",
    required: !passive && block.required === true,
    "aria-describedby": block.hint === undefined ? undefined : hintId,
    defaultValue: block.value,
  };
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {passive ? <bdi>{t(block.label)}</bdi> : t(block.label)}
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
        <p className="field__hint" id={hintId} dir={passive ? "auto" : undefined}>
          {t(block.hint)}
        </p>
      )}
    </div>
  );
}
