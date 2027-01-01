// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment happy-dom
// The form of a record: the real one, with the answers of the server and its newer data given by
// hand. Names and values are invented.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const save = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
vi.mock("../app/records/actions", () => ({ writeRecordAction: save }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => undefined,
  useRouter: () => ({ push }),
}));

import { RecordValues } from "../app/records/record-values";
import type { ValueField } from "../app/records/value-rows";
import { ContactValuesDraft } from "../app/records/values-state";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const limits = {
  ...{ fields: 32, depth: 8, schemaBytes: 1024, dataBytes: 1024, jsonDepth: 24 },
  ...{ jsonInputFactor: 8, numericIntegerDigits: 15, numericScale: 15 },
};
const field = (id: string, definition: object, value: string | null = null, required = false) =>
  ({ id, label: id, definition, value, revision: value ?? "", required }) as ValueField;
const text = (value: string | null = null) =>
  field("Oggetto", { type: "string", minLength: "1" }, value, true);
const note = (value: string | null = null) => field("Note", { type: "string" }, value);
const area = (value: string | null = null) =>
  field("Area", { type: "string", enum: ["Bagno", "Cucina"] }, value);
const hours = (value: string | null = null) => field("Durata", { type: "number" }, value);
const SITES = [
  { id: "mi", name: "Milano" },
  { id: "to", name: "Torino" },
];
const type = {
  id: "visita",
  sites: SITES,
  versions: [
    { id: "v2", name: "Versione 2", fields: [text(), area(), hours()] },
    { id: "v1", name: "Versione 1", fields: [text(), area()] },
  ],
};

let root: Root;
let place: HTMLElement;
type Props = Omit<Parameters<typeof RecordValues>[0], "person" | "locale" | "limits">;
// The key stands for a new query: Next starts the page again and keeps the layout.
const show = (props: Props, key = "page") =>
  act(async () =>
    root.render(
      <ContactValuesDraft>
        <RecordValues key={key} person="p" locale="it" limits={limits} {...props} />
      </ContactValuesDraft>,
    ),
  );
const record = (revision: string, fields: ValueField[]) => ({
  record: { id: "r", revision, fields },
});
const control = (label: string) => {
  const found = [...place.querySelectorAll("label")].find((item) => item.textContent === label);
  return document.getElementById(found?.htmlFor ?? "") as HTMLInputElement;
};
const write = (label: string, value: string) =>
  act(async () => {
    const element = control(label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(
      element,
      value,
    );
    const event = element.tagName === "SELECT" ? "change" : "input";
    element.dispatchEvent(new Event(event, { bubbles: true }));
  });
const press = (name: string) =>
  act(async () =>
    [...place.querySelectorAll("button")].find((item) => item.textContent === name)?.click(),
  );
/** What a screen reader says of a control, and whether it is marked as wrong. */
const about = (label: string) => {
  const element = control(label);
  const ids = element.getAttribute("aria-describedby")?.split(" ") ?? [];
  return [
    element.getAttribute("aria-invalid"),
    ...ids.map((id) => document.getElementById(id)?.textContent),
  ];
};
const notice = () => place.querySelector("h2 + div")?.textContent;

beforeEach(() => {
  save.mockReset();
  push.mockReset();
  place = document.body.appendChild(document.createElement("div"));
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  place.remove();
});

it("says what is missing beside each field and keeps the choices through every refusal", async () => {
  await show({ type });
  await write("Area", '"Cucina"');
  await write("Durata", "un'ora");
  await press("Crea record");
  expect(save).not.toHaveBeenCalled();
  expect(about("Sede")).toEqual(["true", "Compila questo campo."]);
  expect(about("Oggetto")).toEqual([
    "true",
    "Compila questo campo.",
    "Obbligatorio. Lunghezza: almeno 1.",
  ]);
  expect(about("Durata")[1]).toContain("Scrivi un numero");
  expect(about("Area")).toEqual([null]);
  expect(document.activeElement).toBe(control("Sede"));
  expect(notice()).toBe("Il record non è stato salvato. Controlla i campi segnalati.");

  await write("Sede", "to");
  await write("Oggetto", "Sopralluogo");
  await write("Durata", "1,50");
  expect(notice()).toBeUndefined();
  for (const [answer, said] of [
    ["denied", "in questo momento non puoi fare questa modifica"],
    ["limit", "troppo grande"],
    ["data", "Un valore non rispetta le regole"],
  ] as const) {
    save.mockResolvedValueOnce({ answer });
    await press("Crea record");
    expect(notice()).toContain(said);
    expect(document.activeElement?.textContent).toBe(notice());
  }
  save.mockRejectedValueOnce(new Error("offline"));
  await press("Crea record");
  expect(notice()).toContain("potrebbe essere già salvato");
  // A search on the same page, and the form starts from what was there.
  await show({ type }, "search");
  expect(["Sede", "Oggetto", "Area", "Durata"].map((label) => control(label).value)).toEqual([
    ...["to", "Sopralluogo", '"Cucina"', "1,50"],
  ]);

  save.mockResolvedValueOnce({ answer: "saved", id: "new" });
  await press("Crea record");
  expect(save).toHaveBeenLastCalledWith({
    typeId: "visita",
    versionId: "v2",
    siteId: "to",
    data: '{"Oggetto":"Sopralluogo","Area":"Cucina","Durata":1.5}',
  });
  expect(push).toHaveBeenCalledWith("/records?record=new&answer=saved");
  expect(control("Oggetto").value).toBe("");
});

it("sends only the fields of the chosen version and keeps the others for a change of mind", async () => {
  await show({ type: { ...type, sites: SITES.slice(0, 1) } });
  expect(control("Sede").value).toBe("mi");
  await write("Oggetto", "Visita");
  await write("Durata", "2");
  await write("Versione", "v1");
  expect(control("Durata")).toBeNull();
  expect(control("Oggetto").value).toBe("Visita");
  save.mockResolvedValue({ answer: "denied" });
  // The page says what the chosen version leaves out before the save.
  expect(about("Versione")[1]).toContain("non verrà salvato:Durata: 2");
  await press("Crea record");
  expect(save).toHaveBeenLastCalledWith({
    ...{ typeId: "visita", versionId: "v1", siteId: "mi", data: '{"Oggetto":"Visita"}' },
  });
  await write("Versione", "v2");
  expect(control("Durata").value).toBe("2");
  await press("Annulla modifiche");
  expect(control("Oggetto").value).toBe("");
});

it("never saves over what another person wrote, and asks only about the same field", async () => {
  await show(record("one", [text('"Prima"'), note('"Mia"'), hours("12345678901234.123456789")]));
  expect(control("Durata").value).toBe("12345678901234,123456789");
  await write("Oggetto", "Dopo");
  save.mockResolvedValueOnce({ answer: "conflict" });
  await press("Salva record");
  expect(save).toHaveBeenLastCalledWith({
    ...{ target: "r", revision: "one" },
    data: '{"Oggetto":"Dopo","Note":"Mia","Durata":12345678901234.123456789}',
  });
  // The other person changed the notes only: theirs arrive, mine wait for a new save.
  await show(record("two", [text('"Prima"'), note('"Loro"'), hours("3")]));
  expect(notice()).toContain("qualcuno lo ha cambiato mentre scrivevi");
  expect(control("Oggetto").value).toBe("Dopo");
  expect(control("Note").value).toBe("Loro");

  // Then the same field.
  await show(record("three", [text('"Di altri"'), note('"Loro"'), hours("3")]));
  expect(about("Oggetto")[1]).toContain("Valore salvato: Di altri");
  save.mockClear();
  await press("Salva record");
  expect(save).not.toHaveBeenCalled();
  await press("Tieni il mio");
  save.mockResolvedValueOnce({ answer: "saved", id: "r" });
  await press("Salva record");
  expect(save).toHaveBeenLastCalledWith({
    ...{ target: "r", revision: "three" },
    data: '{"Oggetto":"Dopo","Note":"Loro","Durata":3}',
  });
  await show(record("four", [text('"Dopo"'), note('"Loro"'), hours("3")]));
  expect(notice()).toBe("Salvato.");
});

it("takes an emptied field away and does not let a required one go", async () => {
  await show(record("one", [text('"Prima"'), note('""'), hours("0"), area('"Bagno"')]));
  await write("Oggetto", "");
  await press("Salva record");
  expect(about("Oggetto")[1]).toBe("Compila questo campo.");
  await write("Oggetto", "Prima");
  await write("Area", "");
  save.mockResolvedValueOnce({ answer: "saved", id: "r" });
  await act(async () => {
    control("Durata").dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
    );
  });
  // Zero and a text that was saved without characters stay.
  expect(save.mock.lastCall?.[0].data).toBe('{"Oggetto":"Prima","Note":"","Durata":0}');
});

it("never changes the site or the version by itself, and asks again when one is gone", async () => {
  const [two, one] = type.versions as [(typeof type.versions)[0], (typeof type.versions)[0]];
  const only = { id: "visita", sites: SITES.slice(0, 1), versions: [one] };
  // Nothing was chosen: what the page showed when the person started to write still counts.
  await show({ type: only });
  await write("Oggetto", "Bozza");
  await show({ type: { ...only, sites: SITES, versions: [two, one] } }, "published");
  expect([control("Sede").value, control("Versione").value]).toEqual(["mi", "v1"]);

  await show({ type: { ...only, sites: SITES.slice(1) } }, "moved");
  expect(control("Sede").value).toBe("");
  expect(about("Sede")).toEqual(["true", expect.stringContaining("non è più disponibile")]);
  await press("Crea record");
  expect(save).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(control("Sede"));
  await write("Sede", "to");
  expect(about("Sede")).toEqual([null]);

  await show({ type: { ...only, sites: SITES, versions: [two, one] } }, "both");
  await write("Versione", "v2");
  await write("Durata", "2");
  await show({ type: { ...only, sites: SITES } }, "withdrawn");
  expect(control("Versione").value).toBe("");
  expect(about("Versione")).toEqual(["true", expect.stringContaining("non è più disponibile")]);
  // The text of the field that goes away stays readable, before and after the choice.
  expect(control("Durata").value).toBe("2");
  await press("Crea record");
  expect(save).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(control("Versione"));
  await write("Versione", "v1");
  expect(about("Versione")[1]).toContain("Durata: 2");

  // The save finds it out first.
  save.mockResolvedValueOnce({ answer: "site" });
  await press("Crea record");
  expect(save.mock.lastCall?.[0]).toMatchObject({ siteId: "to", versionId: "v1" });
  expect(about("Sede")).toEqual(["true", expect.stringContaining("non è più disponibile")]);
  expect(notice()).toContain("Controlla i campi segnalati");
  await write("Sede", "mi");
  save.mockResolvedValueOnce({ answer: "saved", id: "new" });
  await press("Crea record");
  expect(save.mock.lastCall?.[0]).toMatchObject({
    ...{ siteId: "mi", versionId: "v1", data: '{"Oggetto":"Bozza"}' },
  });
});

it("says beside a list or a group which part is wrong", async () => {
  const group = field("Dettaglio", {
    type: "object",
    properties: {
      qty: { type: "number", title: "Quantità" },
      righe: { type: "array", items: { type: "integer", minimum: "1" } },
    },
    additionalProperties: false,
  });
  await show(record("one", [text('"Prima"'), group]));
  const label = "Valore JSON di Dettaglio";
  for (const [raw, said] of [
    ['{"qty":"lettere"}', "Quantità: Scrivi un numero"],
    ['{"righe":[3,0]}', "righe › elemento 2: Il minimo è 1."],
    ['{"altro":1}', "altro: Questo campo non è previsto."],
    ["[]", "Scrivi un gruppo di campi"],
  ] as const) {
    await write(label, raw);
    await press("Salva record");
    expect(save).not.toHaveBeenCalled();
    expect(about(label)[0]).toBe("true");
    expect(about(label)[1]).toContain(said);
    expect(control(label).value).toBe(raw);
    expect(document.activeElement).toBe(control(label));
  }
  save.mockResolvedValueOnce({ answer: "saved", id: "r" });
  await write(label, '{"qty":1.50,"righe":[3]}');
  await press("Salva record");
  expect(save.mock.lastCall?.[0].data).toBe(
    '{"Oggetto":"Prima","Dettaglio":{"qty":1.50,"righe":[3]}}',
  );
});
