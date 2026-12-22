// SPDX-License-Identifier: AGPL-3.0-only
// The core's drawing of the plugin-ui building blocks. Blocks are data; the
// look comes only from the core's stylesheet (app/globals.css).

import type {
  Block,
  ButtonBlock,
  FieldBlock,
  ListBlock,
  ModelBlock,
  PluginActionRef,
} from "@weft/plugin-ui";
import { type FormEvent, type RefObject, useId } from "react";
import type { Locale } from "../i18n/locale";
import type { ModelChoices } from "../lib/model-assets";
import { ModelPicker } from "./model-viewer";

export type BlockViewerContext = {
  readonly contactId?: string | undefined;
  readonly pluginId?: string | undefined;
  readonly locale: Locale;
  readonly resolvedAssets?: ModelChoices | undefined;
};

type BlockInteraction = {
  readonly disabled?: boolean | undefined;
  readonly pending?: boolean | undefined;
  readonly invalidField?: string | undefined;
  readonly errorId?: string | undefined;
  readonly onInvoke?: ((action: PluginActionRef) => void) | undefined;
};

type Props<B, K extends string> = {
  block: B;
  t: (key: K) => string;
  passive?: boolean | undefined;
  interaction?: BlockInteraction | undefined;
  viewerContext?: BlockViewerContext | undefined;
  blockIndex?: number | undefined;
};

export function hasInteractiveAction(blocks: readonly Block[]): boolean {
  return blocks.some((block) => block.component === "button" && block.action !== undefined);
}

export function Blocks<K extends string>({
  blocks,
  t,
  passive,
  interaction,
  viewerContext,
}: {
  blocks: readonly Block<K>[];
  t: (key: K) => string;
  passive?: boolean | undefined;
  interaction?: BlockInteraction | undefined;
  viewerContext?: BlockViewerContext | undefined;
}) {
  return blocks.map((block, index) => (
    <BlockView
      // Blocks are a fixed sequence for one render, so the position is a stable key.
      // biome-ignore lint/suspicious/noArrayIndexKey: see above.
      key={index}
      block={block}
      t={t}
      passive={passive ?? false}
      interaction={interaction}
      viewerContext={viewerContext}
      blockIndex={index}
    />
  ));
}

export function InteractiveBlocks<K extends string>({
  blocks,
  t,
  disabled,
  pending,
  invalidField,
  errorId,
  formRef,
  viewerContext,
  onAction,
}: {
  blocks: readonly Block<K>[];
  t: (key: K) => string;
  disabled?: boolean | undefined;
  pending?: boolean | undefined;
  invalidField?: string | undefined;
  errorId?: string | undefined;
  formRef?: RefObject<HTMLFormElement | null> | undefined;
  viewerContext?: BlockViewerContext | undefined;
  onAction: (action: PluginActionRef, values: Record<string, string>) => void;
}) {
  const fieldNames = blocks.flatMap((block) => (block.component === "field" ? [block.name] : []));
  const firstSubmitAction = blocks.find(
    (block): block is ButtonBlock<K> & { readonly action: PluginActionRef } =>
      block.component === "button" && block.submit === true && block.action !== undefined,
  )?.action;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || pending) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const chosen = submitter?.getAttribute("data-plugin-action") ?? firstSubmitAction;
    if (!chosen) return;
    const formData = new FormData(event.currentTarget);
    const values: Record<string, string> = {};
    for (const name of fieldNames) {
      const entry = formData.get(name);
      values[name] = typeof entry === "string" ? entry : "";
    }
    onAction(chosen as PluginActionRef, values);
  }

  return (
    <form ref={formRef} className="slot__blocks" onSubmit={handleSubmit}>
      <Blocks
        blocks={blocks}
        t={t}
        passive={false}
        viewerContext={viewerContext}
        interaction={{
          // Keep controls focusable during pending submissions so keyboard users
          // never lose their position; handleSubmit/onInvoke guard against re-entry.
          disabled,
          pending,
          invalidField,
          errorId,
          onInvoke: (action) => {
            if (disabled || pending) return;
            onAction(action, {});
          },
        }}
      />
    </form>
  );
}

export function BlockView<K extends string>({
  block,
  t,
  passive,
  interaction,
  viewerContext,
  blockIndex,
}: Props<Block<K>, K>) {
  switch (block.component) {
    case "button":
      return (
        <ButtonView block={block} t={t} passive={passive ?? false} interaction={interaction} />
      );
    case "list":
      return <ListView block={block} t={t} passive={passive ?? false} />;
    case "field":
      return <FieldView block={block} t={t} passive={passive ?? false} interaction={interaction} />;
    case "model":
      return (
        <ModelBlockView block={block} t={t} viewerContext={viewerContext} blockIndex={blockIndex} />
      );
    default: {
      const unknownBlock: never = block;
      throw new Error(`unknown building block: ${JSON.stringify(unknownBlock)}`);
    }
  }
}

function ModelBlockView<K extends string>({
  block,
  t,
  viewerContext,
  blockIndex,
}: Props<ModelBlock<K>, K>) {
  if (viewerContext && !viewerContext.contactId) return null;
  const resolved =
    blockIndex !== undefined ? viewerContext?.resolvedAssets?.[blockIndex] : undefined;
  return (
    <ModelPicker
      resolved={resolved}
      label={t(block.label)}
      description={t(block.description)}
      empty={t(block.empty)}
      format={block.format}
      pluginId={viewerContext?.pluginId}
      contactId={viewerContext?.contactId}
      locale={viewerContext?.locale ?? "en"}
    />
  );
}

function ButtonView<K extends string>({
  block,
  t,
  passive,
  interaction,
}: Props<ButtonBlock<K>, K>) {
  const interactive = interaction !== undefined;
  const hasAction = block.action !== undefined;
  const isSubmit = !passive && block.submit === true && (!interactive || hasAction);
  const isDisabled = passive || (interactive && (!hasAction || interaction.disabled === true));
  const isPending = interactive && interaction.pending === true;
  const action = block.action;
  return (
    <button
      type={isSubmit ? "submit" : "button"}
      disabled={isDisabled}
      aria-disabled={isPending && !isDisabled ? "true" : undefined}
      className={`button button--${block.variant ?? "secondary"}`}
      data-plugin-action={interactive && action ? action : undefined}
      aria-busy={isPending ? "true" : undefined}
      onClick={
        interactive && !isSubmit && action
          ? () => {
              interaction.onInvoke?.(action);
            }
          : undefined
      }
    >
      {passive || interactive ? <bdi>{t(block.label)}</bdi> : t(block.label)}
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

function FieldView<K extends string>({ block, t, passive, interaction }: Props<FieldBlock<K>, K>) {
  // A form name may repeat across forms on one page, so the element ids come
  // from React and are unique per rendered field.
  const id = useId();
  const hintId = `${id}hint`;
  const interactive = interaction !== undefined;
  const isPending = interactive && interaction.pending === true;
  const isInvalid = interactive && interaction.invalidField === block.name;
  const describedBy = [
    block.hint !== undefined ? hintId : undefined,
    isInvalid ? interaction.errorId : undefined,
  ]
    .filter((entry): entry is string => entry !== undefined)
    .join(" ");
  const common = {
    id,
    name: passive ? undefined : block.name,
    disabled: passive || (interactive && interaction.disabled === true),
    dir: passive || interactive ? ("auto" as const) : undefined,
    className: "field__input",
    required: !passive && block.required === true,
    "aria-describedby": describedBy || undefined,
    "aria-invalid": isInvalid ? ("true" as const) : undefined,
    "aria-disabled": isPending ? ("true" as const) : undefined,
    defaultValue: block.value,
  };
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {passive || interactive ? <bdi>{t(block.label)}</bdi> : t(block.label)}
      </label>
      {block.input === "text" ? (
        <input {...common} type="text" readOnly={isPending} />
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
        <p className="field__hint" id={hintId} dir={passive || interactive ? "auto" : undefined}>
          {t(block.hint)}
        </p>
      )}
    </div>
  );
}
