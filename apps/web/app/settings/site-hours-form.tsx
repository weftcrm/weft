// SPDX-License-Identifier: AGPL-3.0-only
"use client";
import type { SITE_HOURS_BOUNDS, SiteHours, SiteHoursView, SiteInterval } from "@weft/core";
import { useActionState, useId, useState } from "react";
import { Icon } from "../../ui/icon";
import { FormError } from "../../ui/input";
import { Submit } from "../../ui/submit";
import type { SiteHoursAnswer, SiteHoursTexts } from "./site-hours-texts";

type Row = SiteInterval & { readonly key: number };
/** What a new interval of a day starts from: the morning, then the afternoon. */
const USUAL = [
  { opens: "09:00", closes: "13:00" },
  { opens: "15:00", closes: "19:00" },
];
const NUMBERS = [
  ["minutes", "minutes", 1],
  ["gap", "gap", 1],
  ["notice", "notice", 60],
  ["daysAhead", "ahead", 1],
] as const;

function dayAfter(day: string): string {
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

export function SiteHoursForm({
  view,
  weekdays,
  bounds,
  texts,
  action,
}: {
  view: SiteHoursView;
  /** Monday first. */
  weekdays: readonly string[];
  bounds: typeof SITE_HOURS_BOUNDS;
  texts: SiteHoursTexts;
  action: (
    previous: SiteHoursAnswer,
    change: { site: string; mark: string; data: SiteHours },
  ) => Promise<SiteHoursAnswer>;
}) {
  const id = useId();
  const [problem, send] = useActionState(action, null);
  const [next, setNext] = useState(view.saved?.hours.length ?? 0);
  // A date that is over is not shown, and goes away with the next change.
  const [rows, setRows] = useState<readonly Row[]>(() =>
    (view.saved?.hours ?? [])
      .map((row, key) => ({ ...row, key }))
      .filter((row) => row.day === null || row.day >= view.today),
  );
  const [numbers, setNumbers] = useState(() => {
    const { minutes, gap, notice, daysAhead } = view.saved ?? {
      minutes: 60,
      gap: 0,
      notice: 120,
      daysAhead: 30,
    };
    return { minutes, gap, notice, daysAhead };
  });
  const [receivers, setReceivers] = useState<readonly string[]>(() => {
    const here = view.people.map((person) => person.id);
    if (view.saved) return view.saved.receivers.filter((person) => here.includes(person));
    return here.length === 1 ? here : [];
  });
  const [video, setVideo] = useState(view.saved?.video === true);
  const add = (row: SiteInterval) => {
    setRows([...rows, { ...row, key: next }]);
    setNext(next + 1);
  };
  const change = (key: number, part: Partial<SiteInterval>) =>
    setRows(rows.map((row) => (row.key === key ? { ...row, ...part } : row)));
  const remove = (key: number) => setRows(rows.filter((row) => row.key !== key));
  const of = (weekday: number) => rows.filter((row) => row.weekday === weekday);
  /** Tuesday to Saturday take the hours of Monday. */
  const same = () => {
    const monday = of(1);
    const copies = [2, 3, 4, 5, 6].flatMap((weekday) => monday.map((row) => ({ ...row, weekday })));
    setRows([
      ...rows.filter((row) => row.weekday === null || row.weekday === 1 || row.weekday === 7),
      ...copies.map((row, index) => ({ ...row, key: next + index })),
    ]);
    setNext(next + copies.length);
  };
  const dates = rows.filter((row) => row.day !== null);

  const times = (row: Row, name: string) => (
    <>
      {(["opens", "closes"] as const).map((side) => (
        <input
          key={side}
          className="field__input"
          type="time"
          required
          aria-label={`${name}: ${texts[side]}`}
          value={row[side] ?? ""}
          onChange={(event) => change(row.key, { [side]: event.target.value })}
        />
      ))}
    </>
  );
  const cross = (row: Row, name: string) => (
    <button
      type="button"
      className="button button--ghost"
      aria-label={`${name}: ${texts.remove}`}
      onClick={() => remove(row.key)}
    >
      <Icon name="x" size={15} />
    </button>
  );

  return (
    <form
      className="form"
      action={() =>
        send({
          site: view.id,
          mark: view.mark,
          data: { ...numbers, receivers, video, hours: rows.map(({ key: _, ...row }) => row) },
        })
      }
    >
      <fieldset className="hours__week">
        <legend className="field__label">{texts.week}</legend>
        {weekdays.map((name, index) => {
          const list = of(index + 1);
          const usual = USUAL[list.length];
          const start = usual && (list.at(-1)?.closes ?? "") < usual.opens ? usual : undefined;
          return (
            <div className="hours__day" key={name} data-weekday={index + 1}>
              <span className="hours__name">{name}</span>
              <div className="hours__list">
                {list.length === 0 ? <span className="team__detail">{texts.closed}</span> : null}
                {list.map((row) => (
                  <div className="hours__row" key={row.key}>
                    {times(row, name)}
                    {cross(row, name)}
                  </div>
                ))}
              </div>
              <button
                type="button"
                className="button"
                aria-label={`${name}: ${texts.add}`}
                onClick={() =>
                  add({ weekday: index + 1, day: null, ...(start ?? { opens: "", closes: "" }) })
                }
              >
                <Icon name="plus" size={15} />
                {texts.add}
              </button>
              {index === 0 && list.length > 0 ? (
                <button type="button" className="button hours__same" onClick={same}>
                  {texts.same}
                </button>
              ) : null}
            </div>
          );
        })}
      </fieldset>

      <fieldset className="hours__week">
        <legend className="field__label">{texts.days}</legend>
        <p className="field__hint">{texts["days.hint"]}</p>
        {dates.map((row) => (
          <div className="hours__row" key={row.key}>
            <input
              className="field__input"
              type="date"
              required
              min={view.today}
              aria-label={texts.day}
              value={row.day ?? ""}
              onChange={(event) => change(row.key, { day: event.target.value })}
            />
            <label className="choices__option">
              <input
                type="checkbox"
                checked={row.opens === null}
                onChange={(event) =>
                  change(
                    row.key,
                    event.target.checked ? { opens: null, closes: null } : { ...USUAL[0] },
                  )
                }
              />
              {texts["day.closed"]}
            </label>
            {row.opens === null ? null : times(row, row.day ?? texts.day)}
            {cross(row, row.day ?? texts.day)}
          </div>
        ))}
        <button
          type="button"
          className="button"
          onClick={() =>
            add({
              weekday: null,
              day: dayAfter(dates.at(-1)?.day || view.today),
              opens: null,
              closes: null,
            })
          }
        >
          <Icon name="plus" size={15} />
          {texts["days.add"]}
        </button>
      </fieldset>

      <div className="hours__numbers">
        {NUMBERS.map(([name, label, unit]) => (
          <div className="field" key={name}>
            <label className="field__label" htmlFor={id + name}>
              {texts[label]}
            </label>
            <input
              id={id + name}
              className="field__input"
              type="number"
              inputMode="numeric"
              required
              min={Math.ceil(bounds[name].min / unit)}
              max={bounds[name].max / unit}
              value={Number.isNaN(numbers[name]) ? "" : numbers[name] / unit}
              onChange={(event) =>
                setNumbers({ ...numbers, [name]: event.target.valueAsNumber * unit })
              }
            />
          </div>
        ))}
      </div>

      <fieldset className="choices">
        <legend className="field__label">{texts.receivers}</legend>
        <p className="field__hint">
          {view.people.length === 0 ? texts["receivers.none"] : texts["receivers.hint"]}
        </p>
        {view.people.map((person) => (
          <label className="choices__option" key={person.id}>
            <input
              type="checkbox"
              checked={receivers.includes(person.id)}
              onChange={(event) =>
                setReceivers(
                  event.target.checked
                    ? [...receivers, person.id]
                    : receivers.filter((other) => other !== person.id),
                )
              }
            />
            {person.name ?? texts.hidden}
          </label>
        ))}
      </fieldset>
      <fieldset className="choices">
        <label className="choices__option">
          <input
            type="checkbox"
            checked={video}
            onChange={(event) => setVideo(event.target.checked)}
          />
          {texts.video}
        </label>
        <p className="field__hint">{texts["video.hint"]}</p>
      </fieldset>
      <FormError text={problem === null ? undefined : texts[problem]} />
      {problem === "error.changed" ? (
        <a className="button" href="/settings#team">
          {texts.reload}
        </a>
      ) : null}
      <Submit primary label={texts.save} />
    </form>
  );
}
