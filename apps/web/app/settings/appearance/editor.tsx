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
  SWATCHES,
  scaledStyle,
  themeCorrection,
  themeVariables,
} from "@weft/theme";
import { type CSSProperties, useEffect, useId, useMemo, useRef, useState } from "react";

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
  return `${t(`appearance.size.${size}`)} · ${scaledStyle(13, 20, size)[0]}`;
}

/** The screens the preview draws. */
export const PREVIEW_SCREENS = ["contacts", "agenda"] as const;
export type PreviewScreen = (typeof PREVIEW_SCREENS)[number];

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
  const style = themeVariables(theme) as CSSProperties;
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
          <span className={`preview__nav${screen === "contacts" ? " preview__nav--on" : ""}`}>
            {t("nav.contacts")}
          </span>
          <span className={`preview__nav${screen === "agenda" ? " preview__nav--on" : ""}`}>
            {t("nav.agenda")}
          </span>
          <span className="preview__nav">{t("nav.settings")}</span>
        </div>
        <div className="preview__main">
          <p
            className={`preview__flag preview__flag--${passes ? "pass" : "fail"}`}
            data-testid="preview-flag"
          >
            {passes ? t("appearance.preview.flag.pass") : t("appearance.preview.flag.fail")}
          </p>
          {screen === "contacts" ? (
            <>
              <div className="preview__head">
                <p className="preview__title">{t("nav.contacts")}</p>
                <span className="button button--primary">{t("contacts.add")}</span>
              </div>
              <div>
                <div className="preview__row preview__row--on">
                  <span>
                    <input type="checkbox" checked readOnly tabIndex={-1} /> Anna Ferrari
                  </span>
                  <span className="badge badge--amber">
                    {t("contacts.status.ready.in_contact")}
                  </span>
                </div>
                <div className="preview__row">
                  <span>Paolo Greco</span>
                  <span className="badge badge--green">{t("contacts.status.ready.customer")}</span>
                </div>
                <div className="preview__row">
                  <span>Chiara Esposito</span>
                  <span className="badge badge--blue">{t("contacts.status.ready.new")}</span>
                </div>
              </div>
              <p style={{ margin: 0 }}>
                <span className="preview__link">{t("appearance.preview.link")}</span>
              </p>
              <div className="preview__head">
                <span className="button">{t("agenda.title")}</span>
                <span className="button button--primary">{t("appearance.preview.save")}</span>
              </div>
            </>
          ) : (
            <>
              <div className="preview__head">
                <p className="preview__title">{t("agenda.title")}</p>
                <span className="button button--primary">{t("agenda.today")}</span>
              </div>
              <p className="preview__caption">{t("agenda.list")}</p>
              <div>
                <div className="preview__row preview__row--on">
                  <span>
                    <input type="checkbox" checked readOnly tabIndex={-1} /> 09:30 · Anna Ferrari
                  </span>
                  <span className="badge badge--amber">
                    {t("contacts.status.ready.in_contact")}
                  </span>
                </div>
                <div className="preview__row">
                  <span>11:00 · Paolo Greco</span>
                  <span className="badge badge--green">{t("contacts.status.ready.customer")}</span>
                </div>
                <div className="preview__row">
                  <span>15:30 · Chiara Esposito</span>
                  <span className="badge badge--blue">{t("contacts.status.ready.new")}</span>
                </div>
              </div>
              <p style={{ margin: 0 }}>
                <span className="preview__link">{t("appearance.preview.link")}</span>
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function ThemeEditor({
  current,
  revision,
  texts,
  apply,
}: {
  current: CompanyTheme;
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
  const [mode, setMode] = useState<"light" | "dark">("light");
  const [screen, setScreen] = useState<PreviewScreen>("contacts");
  const [colourOpen, setColourOpen] = useState(false);
  const confirm = useRef<HTMLDialogElement>(null);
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
    const value = { ...draft, ...next } as CompanyTheme;
    if (changedSettings(draft, value).length === 0) return;
    setPast((list) => [...list, draft]);
    setDraft(value);
    if (next.accent !== undefined) setHex(next.accent);
  }

  function undo() {
    const last = past.at(-1);
    if (last === undefined) return;
    setPast((list) => list.slice(0, -1));
    setDraft(last);
    setHex(last.accent);
  }

  function openConfirm() {
    if (canApply) confirm.current?.showModal();
  }

  // ⌘Z undoes the last change, ⌘↵ opens the confirmation. A text field keeps its own ⌘Z.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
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
      <div className="theme__panel">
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
                  className="theme__dot"
                  style={{ "--swatch": PRESETS[key].accent } as CSSProperties}
                />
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
            {t("appearance.colour")}
            {dot(changes.includes("accent"))}
            <span className="theme__value">{draft.accent}</span>
          </summary>
          <div className="theme__content">
            <fieldset className="theme__swatches" aria-label={t("appearance.swatches")}>
              {SWATCHES.map((swatch) => (
                <button
                  key={swatch.key}
                  type="button"
                  className="theme__swatch"
                  aria-pressed={draft.accent === swatch.hex}
                  aria-label={`${t(`appearance.swatch.${swatch.key}`)} ${swatch.hex}`}
                  title={t(`appearance.swatch.${swatch.key}`)}
                  style={{ "--swatch": swatch.hex } as CSSProperties}
                  onClick={() => change({ accent: swatch.hex })}
                />
              ))}
            </fieldset>
            <div className="field">
              <label className="field__label" htmlFor={`${id}-hex`}>
                {t("appearance.colour.hex")}
              </label>
              <input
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
                    onClick={() =>
                      change({ accent: proposal.shade, label: labelKey(proposal.label) })
                    }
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
          >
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
            aria-keyshortcuts="Meta+Enter Control+Enter"
          >
            {t("appearance.apply")}
          </button>
        </div>
      </div>

      <section className="theme__preview" aria-labelledby={`${id}-preview`}>
        <div className="preview__head">
          <h2 className="room__heading" id={`${id}-preview`} style={{ margin: 0 }}>
            {t("appearance.preview")}
          </h2>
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
                {t(`settings.preferences.mode.${value}`)}
              </label>
            ))}
          </fieldset>
        </div>
        <p className="field__hint">{t("appearance.preview.hint")}</p>
        <Preview theme={draft} mode={mode} screen={screen} passes={check.canApply} t={t} />
        <p className="theme__summary" role="status" data-testid="contrast-summary">
          {check.canApply
            ? t("appearance.summary.pass", { total })
            : t("appearance.summary.fail", {
                count: check.bad.length,
                passed: total - check.bad.length,
                total,
              })}
        </p>
      </section>

      <dialog ref={confirm} className="dialog" aria-labelledby={`${id}-confirm`}>
        <form className="dialog__body" action={apply}>
          <h2 className="dialog__title" id={`${id}-confirm`}>
            {t("appearance.confirm.title")}
          </h2>
          <ul className="theme__changes">
            {changes.map((setting) => (
              <li key={setting}>
                {settingName[setting]}: {before[setting]} → {after[setting]}
              </li>
            ))}
          </ul>
          <p>{t("appearance.confirm.check")}</p>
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
            <button type="submit" className="button button--primary" disabled={!canApply}>
              {t("appearance.confirm.apply")}
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
