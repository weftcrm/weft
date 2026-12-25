// SPDX-License-Identifier: AGPL-3.0-only
"use client";
// The company theme editor (slice S24b, DESIGN.md section 7, screens 20-24).
//
// The settings are on the left, as sections that open and close and keep their
// value on one row; the preview on the right draws sample screens of the app
// (contacts and agenda) with the draft, on its own element (data-theme,
// data-mode and the theme's variables), so only the person editing sees it,
// with the validator's flag and its summary under it. The validator of
// packages/theme runs on every change: while a pair fails, the colour section
// opens with the warning and its proposals, and Apply, its shortcut and the
// confirmation stay off; so they do while the colour code typed is not a
// colour. The confirmation shows what changes (old → new), the check, and who
// sees it; only then the form goes to the server, with the revision of the
// theme the editor was opened on, and the server checks everything again
// (actions.ts), as the core and the database do: a theme someone else changed
// in the meantime is not overwritten.
import {
  type CompanyTheme,
  changedSettings,
  checkPairs,
  cutRatio,
  DEFAULT_THEME,
  FONT_NAMES,
  FONTS,
  type FontKey,
  LABELS,
  type LabelKey,
  labelKey,
  MIN,
  normalizeHex,
  PRESET_KEYS,
  PRESETS,
  type PresetKey,
  presetOf,
  RADIUS_MAX,
  RADIUS_MIN,
  SIZES,
  type SizeKey,
  STUDIO_SWATCHES,
  SWATCHES,
  scaledStyle,
  themeCorrection,
  themeVariables,
} from "@weft/theme";
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from "react";
import { appearanceVariables } from "../../../lib/appearance";
import { Avatar } from "../../../ui/avatar";
import { Icon } from "../../../ui/icon";
import { Logo } from "../../../ui/logo";
import { command } from "../../../ui/page-commands";
import { Submit } from "../../../ui/submit";

/** The texts of the editor, by key, already in the person's language. */
export type EditorTexts = Readonly<Record<string, string>>;

/** A text with its placeholders filled, as the server's translator does. */
function fill(
  text: string | undefined,
  values?: Readonly<Record<string, string | number>>,
): string {
  if (text === undefined) return "";
  if (values === undefined) return text;
  return text.replace(/\{([a-z][A-Za-z0-9]*)\}/g, (whole, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : whole,
  );
}

function sizeValue(t: (key: string) => string, size: SizeKey): string {
  return `${t(`appearance.size.${size}`)} · ${scaledStyle(14, 20, size)[0]}`;
}

/** The screens the preview draws. */
export const PREVIEW_SCREENS = ["contacts", "agenda"] as const;
export type PreviewScreen = (typeof PREVIEW_SCREENS)[number];

// The sample is always fictional. Editing a theme never fetches real records.
const SAMPLE = [
  { name: "Anna Ferrari", status: "in_contact", colour: "teal", kind: "call", time: "09:30" },
  { name: "Paolo Greco", status: "customer", colour: "green", kind: "meeting", time: "11:00" },
  { name: "Chiara Esposito", status: "new", colour: "blue", kind: "task", time: "15:30" },
] as const;

function Preview({
  theme,
  mode,
  screen,
  passes,
  t,
}: {
  theme: CompanyTheme;
  mode: "light" | "dark";
  screen: PreviewScreen;
  passes: boolean;
  t: (key: string) => string;
}) {
  const style = appearanceVariables(theme) as CSSProperties;
  return (
    <div
      className="preview"
      data-theme="preview"
      data-mode={mode}
      data-screen={screen}
      style={style}
      inert
    >
      <div className="preview__frame">
        <div className="preview__side">
          <Logo className="logo" />
          <span className="preview__nav">
            <Icon name="home" size={15} />
            <span>{t("nav.home")}</span>
          </span>
          {PREVIEW_SCREENS.map((item) => (
            <span
              key={item}
              className={screen === item ? "preview__nav preview__nav--on" : "preview__nav"}
            >
              <Icon name={item === "contacts" ? "users" : "calendar"} size={15} />
              <span>{t(`nav.${item}`)}</span>
            </span>
          ))}
          <span className="preview__nav">
            <Icon name="sliders" size={15} />
            <span>{t("nav.settings")}</span>
          </span>
        </div>
        <div className="preview__main">
          <div className="preview__head">
            <p className="preview__title">{t(`nav.${screen}`)}</p>
            <span className="button button--primary">
              <Icon name={screen === "contacts" ? "plus" : "calendar"} size={15} />
              {t(screen === "contacts" ? "contacts.create" : "agenda.today")}
            </span>
          </div>
          {screen === "contacts" ? (
            <div>
              {SAMPLE.map(({ name, colour, status }) => (
                <div className="preview__row" key={name}>
                  <Avatar name={name} />
                  <span>{name}</span>
                  <span className={`badge badge--${colour}`}>
                    {t(`contacts.status.ready.${status}`)}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="timeline">
              {SAMPLE.map(({ name, time, kind }) => (
                <div key={name} data-kind={kind} className="preview__row">
                  <span className="timeline__mark">
                    <Icon
                      name={kind === "call" ? "phone" : kind === "meeting" ? "meeting" : "tickbox"}
                      size={16}
                    />
                  </span>
                  <span>
                    {time} · {name}
                  </span>
                  <span className="preview__link">{t(`activities.kind.${kind}`)}</span>
                </div>
              ))}
            </div>
          )}
          {screen === "contacts" ? (
            <span className="preview__link">
              {t("appearance.preview.link")} <Icon name="arrow-right" size={14} />
            </span>
          ) : null}
        </div>
      </div>
      <p
        className={`preview__flag preview__flag--${passes ? "pass" : "fail"}`}
        data-testid="preview-flag"
      >
        <Icon name={passes ? "check-circle" : "info"} size={15} />
        {passes ? t("appearance.preview.flag.pass") : t("appearance.preview.flag.fail")}
      </p>
    </div>
  );
}

export function ThemeEditor({
  current,
  initialMode,
  reference,
  revision,
  texts,
  apply,
}: {
  current: CompanyTheme;
  initialMode: "light" | "dark" | "system";
  reference: string;
  /** The revision of `current`; null while the company has no theme of its own. */
  revision: string | null;
  texts: EditorTexts;
  apply: (form: FormData) => Promise<void>;
}) {
  const t = (key: string, values?: Readonly<Record<string, string | number>>) =>
    fill(texts[key], values);
  const [draft, setDraft] = useState<CompanyTheme>(current);
  const [hex, setHex] = useState(current.accent);
  const [past, setPast] = useState<CompanyTheme[]>([]);
  const [mode, setMode] = useState<"light" | "dark">(initialMode === "dark" ? "dark" : "light");
  const [savedView, setSavedView] = useState(false);
  useEffect(() => {
    if (initialMode === "system")
      setMode(document.documentElement.dataset.mode === "dark" ? "dark" : "light");
  }, [initialMode]);
  const [screen, setScreen] = useState<PreviewScreen>("contacts");
  const [colourOpen, setColourOpen] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
  const colourField = useRef<HTMLInputElement>(null);
  const id = useId();

  const check = useMemo(
    () => themeCorrection(draft.accent, draft.label),
    [draft.accent, draft.label],
  );
  const total = useMemo(() => checkPairs(check.tokens).length, [check.tokens]);
  const changes = changedSettings(current, draft);
  // The colour code typed is the colour applied: while it is not a colour,
  // the draft still holds the last one that was, and nothing may be applied.
  const hexValid = normalizeHex(hex) !== null;
  const canApply = hexValid && check.canApply && changes.length > 0;
  const preset = presetOf(draft);

  // A failing colour opens its section, with the warning.
  useEffect(() => {
    if (!check.canApply) setColourOpen(true);
  }, [check.canApply]);

  function change(next: Partial<CompanyTheme>) {
    setSavedView(false);
    if (next.accent !== undefined) setHex(next.accent);
    const value = { ...draft, ...next } as CompanyTheme;
    if (changedSettings(draft, value).length === 0) return;
    setPast((list) => [...list, draft]);
    setDraft(value);
  }

  function swatchButton(swatch: (typeof SWATCHES | typeof STUDIO_SWATCHES)[number]) {
    const name = t(`appearance.swatch.${swatch.key}`);
    return (
      <button
        key={swatch.key}
        type="button"
        className="theme__swatch"
        aria-pressed={draft.accent === swatch.hex}
        aria-label={`${name} ${swatch.hex}`}
        title={name}
        style={{ "--swatch": swatch.hex } as CSSProperties}
        onClick={() => change({ accent: swatch.hex })}
      />
    );
  }

  function undo() {
    const last = past.at(-1);
    if (last === undefined) return;
    setPast((list) => list.slice(0, -1));
    setSavedView(false);
    setDraft(last);
    setHex(last.accent);
  }

  function openConfirm() {
    if (canApply) confirm.current?.showModal();
  }

  // ⌘Z undoes the last change, ⌘↵ opens the confirmation. A text field keeps its own ⌘Z.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        document.querySelector("dialog[open]")
      )
        return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      if (event.key === "Enter") {
        event.preventDefault();
        openConfirm();
      } else if (event.key.toLowerCase() === "z" && !event.shiftKey) {
        const target = event.target as HTMLElement | null;
        if (target instanceof HTMLInputElement && target.type === "text") return;
        event.preventDefault();
        undo();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  const settingName = {
    accent: t("appearance.colour"),
    font: t("appearance.font"),
    size: t("appearance.size"),
    radius: t("appearance.radius"),
  } as const;
  const before = {
    accent: `${current.accent} · ${t(`appearance.label.${current.label}`)}`,
    font: FONT_NAMES[current.font],
    size: sizeValue(t, current.size),
    radius: t("appearance.radius.value", { px: current.radius }),
  };
  const after = {
    accent: `${draft.accent} · ${t(`appearance.label.${draft.label}`)}`,
    font: FONT_NAMES[draft.font],
    size: sizeValue(t, draft.size),
    radius: t("appearance.radius.value", { px: draft.radius }),
  };
  const dot = (changed: boolean) =>
    changed ? (
      <>
        <span className="theme__changed" aria-hidden="true" />
        <span className="visually-hidden">{t("appearance.changed")}</span>
      </>
    ) : null;

  return (
    <div className="theme">
      <div className="theme__panel" id="theme-controls" tabIndex={-1}>
        <details className="theme__section" open>
          <summary>
            {t("appearance.presets")}
            <span className="theme__value">
              {preset === null ? t("appearance.preset.custom") : t(`appearance.preset.${preset}`)}
            </span>
          </summary>
          <div className="theme__content theme__presets">
            {PRESET_KEYS.map((key: PresetKey) => (
              <button
                key={key}
                type="button"
                className="theme__preset"
                aria-pressed={preset === key}
                onClick={() => change(PRESETS[key])}
              >
                <span
                  className="theme__sample"
                  data-theme="sample"
                  data-mode="light"
                  aria-hidden="true"
                  style={themeVariables(PRESETS[key]) as CSSProperties}
                >
                  <span>Aa</span>
                  <span className="theme__lines" />
                </span>
                {t(`appearance.preset.${key}`)}
              </button>
            ))}
          </div>
        </details>

        <details
          className="theme__section"
          open={colourOpen}
          onToggle={(event) => setColourOpen(event.currentTarget.open)}
        >
          <summary>
            <Icon name="palette" size={16} />
            {t("appearance.colour")}
            {dot(changes.includes("accent"))}
            <span className="theme__value">
              <span className="theme__dot" style={{ "--swatch": draft.accent } as CSSProperties} />{" "}
              {draft.accent}
            </span>
          </summary>
          <div className="theme__content">
            <fieldset className="theme__swatches" aria-label={t("appearance.swatches")}>
              <span className="theme__palette">
                {STUDIO_SWATCHES.map(swatchButton)}
                <label className="theme__picker" title={t("appearance.colour.custom")}>
                  <Icon name="picker" size={18} />
                  <input
                    type="color"
                    aria-label={t("appearance.colour.custom")}
                    value={draft.accent}
                    onChange={(event) => {
                      const accent = normalizeHex(event.target.value);
                      if (accent !== null) change({ accent });
                    }}
                  />
                </label>
              </span>
              <span className="theme__palette">{SWATCHES.slice(1).map(swatchButton)}</span>
            </fieldset>
            <div className="field">
              <label className="field__label" htmlFor={`${id}-hex`}>
                {t("appearance.colour.hex")}
              </label>
              <input
                ref={colourField}
                id={`${id}-hex`}
                className="field__input"
                type="text"
                inputMode="text"
                autoComplete="off"
                spellCheck={false}
                maxLength={7}
                value={hex}
                aria-invalid={!hexValid}
                aria-describedby={`${id}-hex-hint`}
                onChange={(event) => {
                  setSavedView(false);
                  setHex(event.target.value);
                  const value = normalizeHex(event.target.value);
                  if (value !== null && value !== draft.accent) {
                    setPast((list) => [...list, draft]);
                    setDraft({ ...draft, accent: value });
                  }
                }}
              />
              <p className="field__hint" id={`${id}-hex-hint`}>
                {!hexValid ? t("appearance.answer.accent") : t("appearance.colour.hint")}
              </p>
            </div>
            <fieldset className="field">
              <legend className="field__label">{t("appearance.label")}</legend>
              <div className="segmented">
                {LABELS.map((label: LabelKey) => (
                  <label key={label} className="segmented__option">
                    <input
                      type="radio"
                      name={`${id}-label`}
                      checked={draft.label === label}
                      onChange={() => change({ label })}
                    />
                    {t(`appearance.label.${label}`)}
                  </label>
                ))}
              </div>
            </fieldset>
            {check.canApply ? null : (
              <div className="theme__warning" role="alert" data-testid="contrast-warning">
                <p>
                  <strong>{t("appearance.warning.title")}</strong>
                </p>
                <p>{t("appearance.warning.text", { count: check.bad.length })}</p>
                <ul>
                  {check.bad.slice(0, 4).map((row) => (
                    <li key={`${row.mode}-${row.fg}-${row.bg}`}>
                      {t("appearance.warning.pair", {
                        fg: row.fg,
                        bg: row.bg,
                        // Cut to one decimal, never rounded up (DESIGN.md).
                        ratio: cutRatio(row.ratio).toFixed(1),
                        min: MIN[row.kind],
                        mode: t(`settings.preferences.mode.${row.mode}`),
                      })}
                    </li>
                  ))}
                </ul>
                {check.proposals.map((proposal) => (
                  <button
                    key={`${proposal.shade}-${proposal.label}`}
                    type="button"
                    className="button"
                    onClick={() => {
                      change({ accent: proposal.shade, label: labelKey(proposal.label) });
                      // The suggestion disappears, so keep focus in the colour controls.
                      colourField.current?.focus();
                    }}
                  >
                    <span
                      className="theme__dot"
                      style={{ "--swatch": proposal.shade } as CSSProperties}
                    />
                    {t("appearance.warning.propose", {
                      shade: proposal.shade,
                      label: t(`appearance.label.${labelKey(proposal.label)}`),
                    })}
                  </button>
                ))}
              </div>
            )}
          </div>
        </details>

        <details className="theme__section">
          <summary>
            <Icon name="type" size={16} />
            {t("appearance.font")}
            {dot(changes.includes("font"))}
            <span className="theme__value">{FONT_NAMES[draft.font]}</span>
          </summary>
          <fieldset className="theme__content segmented" aria-label={t("appearance.font")}>
            {FONTS.map((font: FontKey) => (
              <label
                key={font}
                className="segmented__option"
                style={{ fontFamily: themeVariables({ ...draft, font })["--font-sans"] }}
              >
                <input
                  type="radio"
                  name={`${id}-font`}
                  checked={draft.font === font}
                  onChange={() => change({ font })}
                />
                {FONT_NAMES[font]}
              </label>
            ))}
          </fieldset>
        </details>

        <details className="theme__section">
          <summary>
            <Icon name="size" size={16} />
            {t("appearance.size")}
            {dot(changes.includes("size"))}
            <span className="theme__value">{sizeValue(t, draft.size)}</span>
          </summary>
          <fieldset className="theme__content segmented" aria-label={t("appearance.size")}>
            {SIZES.map((size: SizeKey) => (
              <label key={size} className="segmented__option">
                <input
                  type="radio"
                  name={`${id}-size`}
                  checked={draft.size === size}
                  onChange={() => change({ size })}
                />
                {t(`appearance.size.${size}`)}
              </label>
            ))}
          </fieldset>
        </details>

        <details className="theme__section">
          <summary>
            <Icon name="radius" size={16} />
            {t("appearance.radius")}
            {dot(changes.includes("radius"))}
            <span className="theme__value">
              {t("appearance.radius.value", { px: draft.radius })}
            </span>
          </summary>
          <div className="theme__content field">
            <label className="field__label" htmlFor={`${id}-radius`}>
              {t("appearance.radius")}
            </label>
            <input
              id={`${id}-radius`}
              type="range"
              min={RADIUS_MIN}
              max={RADIUS_MAX}
              step={1}
              value={draft.radius}
              aria-valuetext={t("appearance.radius.value", { px: draft.radius })}
              onChange={(event) => change({ radius: Number(event.target.value) })}
            />
          </div>
        </details>

        <div className="theme__foot">
          <span className="theme__count" role="status">
            {changes.length === 0
              ? t("appearance.changes.none")
              : t("appearance.changes", { count: changes.length })}
          </span>
          <button
            type="button"
            className="button button--ghost"
            disabled={past.length === 0}
            onClick={undo}
            {...command("undo", t("appearance.undo"))}
          >
            <Icon name="undo" size={15} />
            {t("appearance.undo")}
          </button>
          <button
            type="button"
            className="button"
            disabled={changedSettings(draft, DEFAULT_THEME).length === 0}
            onClick={() => change(DEFAULT_THEME)}
          >
            {t("appearance.default")}
          </button>
          <button
            type="button"
            className="button button--primary"
            disabled={!canApply}
            onClick={openConfirm}
            {...command("apply", t("appearance.apply"), undefined, reference)}
            aria-keyshortcuts="Meta+Enter Control+Enter"
          >
            {t("appearance.apply")}
          </button>
          <a
            className="theme__jump"
            href="#theme-preview"
            aria-label={t("appearance.preview.jump")}
          >
            {t("appearance.preview.jump")}
            <Icon name="chevron-down" size={15} />
          </a>
        </div>
      </div>
      <section
        className="theme__preview"
        id="theme-preview"
        tabIndex={-1}
        aria-labelledby={`${id}-preview`}
      >
        <div className="preview__head">
          <h2 className="room__heading" id={`${id}-preview`}>
            {t("appearance.preview")}
          </h2>
          <button
            type="button"
            className="button theme__compare"
            disabled={!changes.length}
            aria-pressed={savedView}
            onClick={() => setSavedView(!savedView)}
            {...command(
              "preview",
              t(savedView ? "appearance.preview.draft" : "appearance.preview.current"),
              "V",
            )}
          >
            <span aria-hidden="true" className="switch-track" />
            {t(savedView ? "appearance.preview.draft" : "appearance.preview.current")}
            <span className="keys" aria-hidden="true">
              <kbd>V</kbd>
            </span>
          </button>
        </div>
        <div className="preview__head">
          <fieldset className="segmented" aria-label={t("appearance.preview.screen")}>
            {PREVIEW_SCREENS.map((value) => (
              <label key={value} className="segmented__option">
                <input
                  type="radio"
                  name={`${id}-screen`}
                  checked={screen === value}
                  onChange={() => setScreen(value)}
                />
                {t(`nav.${value}`)}
              </label>
            ))}
          </fieldset>
          <fieldset className="segmented" aria-label={t("appearance.preview.mode")}>
            {(["light", "dark"] as const).map((value) => (
              <label key={value} className="segmented__option">
                <input
                  type="radio"
                  name={`${id}-mode`}
                  checked={mode === value}
                  onChange={() => setMode(value)}
                />
                <Icon name={value === "light" ? "sun" : "moon"} size={15} />
                {t(`settings.preferences.mode.${value}`)}
              </label>
            ))}
          </fieldset>
        </div>
        <p className="field__hint" role="status">
          {t(savedView ? "appearance.preview.saved" : "appearance.preview.hint")}
        </p>
        <Preview
          theme={savedView ? current : draft}
          mode={mode}
          screen={screen}
          passes={savedView || check.canApply}
          t={t}
        />
        <p
          className={check.canApply ? "theme__summary" : "theme__summary theme__summary--fail"}
          role="status"
          data-testid="contrast-summary"
        >
          {check.canApply
            ? t("appearance.summary.pass", { total })
            : t("appearance.summary.fail", {
                count: check.bad.length,
                passed: total - check.bad.length,
                total,
              })}
        </p>
        <a
          className="theme__jump"
          href="#theme-controls"
          aria-label={t("appearance.preview.controls")}
        >
          <Icon name="arrow-left" size={15} />
          {t("appearance.preview.controls")}
        </a>
      </section>
      <dialog ref={confirm} className="dialog" aria-labelledby={`${id}-confirm`}>
        <form className="dialog__body" action={apply}>
          <h2 className="dialog__title" id={`${id}-confirm`}>
            {t("appearance.confirm.title")}
          </h2>
          <ul className="theme__changes">
            {changes.map((setting) => (
              <li key={setting}>
                <span>{settingName[setting]}: </span>
                <span>
                  {before[setting]} → <strong>{after[setting]}</strong>
                </span>
              </li>
            ))}
          </ul>
          <p className="theme__pass">
            <Icon name="check-circle" />
            {t("appearance.confirm.check")}
          </p>
          <p>{t("appearance.confirm.who")}</p>
          <input type="hidden" name="revision" value={revision ?? ""} />
          <input type="hidden" name="accent" value={draft.accent} />
          <input type="hidden" name="label" value={draft.label} />
          <input type="hidden" name="font" value={draft.font} />
          <input type="hidden" name="size" value={draft.size} />
          <input type="hidden" name="radius" value={String(draft.radius)} />
          <div className="dialog__actions">
            <button type="button" className="button" onClick={() => confirm.current?.close()}>
              {t("appearance.confirm.cancel")}
            </button>
            <Submit primary disabled={!canApply} label={t("appearance.confirm.apply")} />
          </div>
        </form>
      </dialog>
    </div>
  );
}
