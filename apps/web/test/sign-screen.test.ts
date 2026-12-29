// SPDX-License-Identifier: AGPL-3.0-only
import {
  layoutQuote,
  loadPrintSample,
  loadPrintTemplate,
  type PrintInput,
  printContent,
} from "@weft/core";
import { expect, it } from "vitest";
import { screen } from "../app/sign/screen";

/** Just enough of a page for the screen script: elements, text and events. */
class Item {
  children: Item[] = [];
  own = "";
  hidden = false;
  disabled = false;
  value = "";
  className = "";
  attributes = new Map<string, string>();
  onclick: (() => unknown) | null = null;
  onsubmit: ((event: { preventDefault(): void }) => unknown) | null = null;
  constructor(readonly tag: string) {}
  set textContent(text: string) {
    this.own = text;
    this.children = [];
  }
  get textContent(): string {
    return this.own + this.children.map((child) => child.textContent).join("");
  }
  append(...items: Item[]) {
    this.children.push(...items);
  }
  replaceChildren(...items: Item[]) {
    this.own = "";
    this.children = items;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  focus() {}
  /** Each piece of text, one per element. */
  texts(): string[] {
    return [this.own, ...this.children.flatMap((child) => child.texts())].filter(Boolean);
  }
}

async function shown(data: object): Promise<{ texts: string[]; html: string }> {
  const html = await screen().text();
  const script = /<script nonce="[^"]+">([\s\S]*)<\/script>/.exec(html)?.[1];
  if (!script) throw new Error("no script");
  const ids = [...html.matchAll(/ id="([a-zA-Z]+)"/g)].map((match) => match[1] as string);
  const page = new Map(ids.map((id) => [id, new Item(id)]));
  const body = new Item("body");
  body.append(...page.values());
  const document = {
    getElementById: (id: string) => page.get(id) ?? null,
    createElement: (tag: string) => new Item(tag),
    documentElement: { lang: "" },
    title: "",
    body,
  };
  let opened!: () => void;
  const ready = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const fetch = async () => {
    setTimeout(opened, 0);
    return { ok: true, json: async () => data };
  };
  new Function("document", "window", "location", "history", "fetch", "setTimeout", script)(
    document,
    { addEventListener() {} },
    { hash: "#token" },
    { replaceState() {} },
    fetch,
    (work: () => void, ms: number) => (ms > 1000 ? 0 : setTimeout(work, ms)),
  );
  await ready;
  return { texts: body.texts(), html };
}

it("shows every word the signed copy prints, in both languages", async () => {
  const template = await loadPrintTemplate();
  const sample = await loadPrintSample();
  const [first, ...rest] = sample.lines;
  if (!first?.money || !sample.money) throw new Error("the sample has no money");
  const rich: PrintInput = {
    ...sample,
    privacy: "Example notice",
    termsVersion: "Sale 1",
    privacyVersion: "Notice 2",
    lines: [
      { ...first, quantity: 2, money: { ...first.money, discountBps: 1250, vatIncluded: true } },
      ...rest,
    ],
    money: {
      ...sample.money,
      legalNotes: [
        ...sample.money.legalNotes,
        { it: "Nota legale di prova.", en: "A test legal note." },
      ],
    },
  };
  for (const language of ["it", "en"] as const) {
    const input = { ...rich, language };
    const { texts, html } = await shown({
      state: "open",
      locale: language,
      document: printContent(template, input),
      text: "Accetto.",
      signer: "Anna Bianchi",
      last4: "2233",
      codeSent: false,
    });
    const all = texts.join("\n").replace(/\s+/g, " ");
    const layout = layoutQuote(template, input, (text, _font, size) => text.length * size * 0.5);
    const footer = Math.max(...layout.ops.map((op) => ("y" in op ? op.y : 0)));
    const printed = layout.ops.flatMap((op) =>
      op.op === "text" && op.y !== footer ? [op.text.trim().replace(/\s+/g, " ")] : [],
    );
    expect(printed.length).toBeGreaterThan(20);
    expect(
      printed.filter((text) => !all.includes(text)),
      language,
    ).toEqual([]);
    // Quantity and unit price are two cells, never one string.
    const content = printContent(template, input);
    const line = content.lines[0];
    expect(texts).toContain(line?.quantity);
    expect(texts).toContain(line?.unit);
    expect(texts).not.toContain(`${line?.quantity} ${line?.unit}`);
    expect(html).toContain('maxlength="12"');
  }
});
