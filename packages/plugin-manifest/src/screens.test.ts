// SPDX-License-Identifier: MIT
import type { AnySchema } from "ajv";
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import {
  checkManifest,
  checkManifestJson,
  MANIFEST_SCHEMA,
  MAX_MANIFEST_DEPTH,
  screenFileProblem,
} from "./index.ts";

const validate = new Ajv2020({ strict: true }).compile(MANIFEST_SCHEMA as AnySchema);
type Any = Record<string, unknown>;

const closed = { type: "object", properties: {}, additionalProperties: false };
const screen = {
  id: "guide",
  title: { en: "Guide", it: "Guida" },
  script: "./screens/guide.js",
  style: "./screens/guide.css",
  operations: ["panels.estimate@1"],
};
const tab = {
  slot: "contact.detail.tab",
  kind: "declarative",
  view: "./ui/panel.json",
  content: {
    title: { en: "Panel", it: "Pannello" },
    messages: { en: { run: "Run" }, it: { run: "Avvia" } },
    blocks: [{ component: "button", label: "run" }],
  },
};
const action = { id: "panels.estimate", version: 1, risk: "read", effects: ["records.read"] };

function card(screens: unknown, patch: Any = {}): Any {
  return {
    format: 2,
    id: "com.example.panels",
    version: "1.0.0",
    publisher: "example",
    engines: { weft: ">=0.1.0 <1.0.0" },
    requiresCapabilities: {},
    providesCapabilities: {},
    data: {
      adds: { recordTypes: ["panels.answer"] },
      grants: [{ resource: "panels.answer", op: "read", fields: ["value"] }],
      export: false,
      search: [],
    },
    actions: [
      { ...action, interactive: { inputSchema: closed, outputSchema: closed } },
      { ...action, id: "panels.plain" },
    ],
    ui: [tab],
    screens,
    ...patch,
  };
}
const issue = (input: Any) => {
  const checked = checkManifest(input);
  return checked.ok ? "ok" : `${checked.issues[0]?.code} ${checked.issues[0]?.path}`;
};

describe("screens", () => {
  it("accepts a screen and tells the owner who draws it, what it asks and when to refuse", () => {
    const checked = checkManifest(card([screen]));
    expect(checked.ok && checked.summary.en).toContain(
      'Shows its own full page screen, "Guide", for one contact. The publisher draws it, not Weft. ' +
        'It can ask for: "panels.estimate@1". What a person types there can be saved in this ' +
        "plugin's records. Install it only if you trust the publisher.",
    );
    expect(checked.ok && checked.summary.it).toContain(
      'Mostra una propria schermata a pagina intera, "Guida", per un contatto.',
    );
    expect(checked.ok && checked.summary.it).toContain("Installalo solo se ti fidi dell'editore.");
    expect(validate(card([screen]))).toBe(true);
  });

  it("names only interactive operations of the same card", () => {
    for (const reference of ["panels.other@1", "panels.estimate@2", "panels.plain@1"])
      expect(issue(card([{ ...screen, operations: [reference] }]))).toBe(
        "reference manifest.screens[0].operations[0]",
      );
  });

  it("needs the plugin's contact tab, which opens it", () => {
    expect(issue(card([screen], { ui: [] }))).toBe("reference manifest.screens[0]");
  });

  it("refuses two screens with one id", () => {
    expect(issue(card([screen, { ...screen, title: { en: "B", it: "B" } }]))).toBe(
      "duplicate manifest.screens[1]",
    );
  });

  it("keeps the program, other file kinds and paths outside the package off the page", () => {
    for (const [key, value] of [
      ["script", "./plugin.mjs"],
      ["script", "./screens/guide.html"],
      ["script", "../guide.js"],
      ["script", "./screens/../guide.js"],
      ["script", "https://example.com/guide.js"],
      ["script", "./guide.js\n"],
      ["style", "./guide.js"],
      ["id", "../guide"],
      ["id", "Guide"],
      ["title", { en: "x".repeat(61), it: "x" }],
      ["title", { en: "Weft\u202e", it: "x" }],
      ["operations", []],
    ] as const) {
      const input = card([{ ...screen, [key]: value }]);
      expect(issue(input), `${key} ${JSON.stringify(value)}`).not.toBe("ok");
      expect(validate(input), `${key} ${JSON.stringify(value)}`).toBe(false);
    }
    expect(issue(card([{ ...screen, frame: "https://example.com" }]))).toBe(
      "unknown_property manifest.screens[0]",
    );
  });

  it("takes a second contact only as the number two, and says it to the owner", () => {
    const two = card([{ ...screen, people: 2 }]);
    expect(issue(two)).toBe("ok");
    expect(validate(two)).toBe(true);
    for (const people of [1, 3, 0, "2", true, null, 2.5]) {
      const input = card([{ ...screen, people }]);
      expect(issue(input), String(people)).not.toBe("ok");
      expect(validate(input), String(people)).toBe(false);
    }
    const { summary } = checkManifest(two) as { summary: { en: string; it: string } };
    expect(summary.en).toContain("for one contact and, when a person chooses it in Weft, a second");
    expect(summary.it).toContain(
      "per un contatto e, quando una persona lo sceglie in Weft, per un",
    );
  });

  it("takes a scene only in closed values, and names its fields to the owner", () => {
    const object = (properties: Any) => ({ ...closed, properties });
    const width = { type: "integer", minimum: 0, maximum: 500 };
    const model = { type: "string", maxLength: 10, enum: ["oak", "pine"] };
    const list = (items: Any) => ({ type: "array", maxItems: 6, items });
    const scene = object({ model, open: { type: "boolean" }, panels: list(object({ width })) });
    const good = card([{ ...screen, scene }]);
    expect(issue(good)).toBe("ok");
    expect(validate(good)).toBe(true);
    const { summary } = checkManifest(good) as { summary: { en: string; it: string } };
    expect(summary.en).toContain(
      'It can ask for: "panels.estimate@1". It can show these values in a second window, for ' +
        'example on a television: "model", "open" and "panels[].width". Check that none of them ' +
        "says who the person is. What a person types there",
    );
    expect(summary.it).toContain(
      'Può mostrare in una seconda finestra, per esempio su un televisore, questi valori: "model", ' +
        '"open" e "panels[].width".',
    );
    expect(JSON.stringify(checkManifest(card([screen])))).not.toContain("second window");

    // A text without its list could hold a name, wherever it is.
    const free = { type: "string", maxLength: 40 };
    for (const [name, wrong] of Object.entries({
      "free text": object({ model: free }),
      "free text in a list": object({ panels: list(object({ name: free })) }),
      "a number without its ends": object({ width: { type: "number", minimum: 0 } }),
      "no field": object({}),
    }))
      expect(issue(card([{ ...screen, scene: wrong }])), name).toBe(
        "value manifest.screens[0].scene",
      );
    for (const wrong of [model, list(model), { ...scene, additionalProperties: true }, null, {}]) {
      const input = card([{ ...screen, scene: wrong }]);
      expect(issue(input), JSON.stringify(wrong)).not.toBe("ok");
      expect(validate(input), JSON.stringify(wrong)).toBe(false);
    }
  });

  it("reads a scene from the text of the card as deep as its grammar, and nothing beside it", () => {
    const object = (properties: Any) => ({ ...closed, properties });
    const model = { type: "string", maxLength: 10, enum: ["oak", "pine"] };
    const nested = (levels: number, wrap: (rule: Any) => Any) => {
      let rule: Any = model;
      for (let level = 1; level < levels; level++) rule = wrap(rule);
      return card([{ ...screen, scene: object({ next: rule }) }]);
    };
    const text = (input: unknown) => {
      const checked = checkManifestJson(JSON.stringify(input));
      return checked.ok ? "ok" : `${checked.issues[0]?.code} ${checked.issues[0]?.path}`;
    };
    const list = (items: Any) => ({ type: "array", maxItems: 6, items });
    // A list of objects, as in a scene with some panels.
    expect(text(card([{ ...screen, scene: object({ panels: list(object({ model })) }) }]))).toBe(
      "ok",
    );
    for (const wrap of [(rule: Any) => object({ next: rule }), list]) {
      expect(issue(nested(5, wrap))).toBe("ok");
      expect(text(nested(5, wrap))).toBe("ok");
      expect(issue(nested(6, wrap))).not.toBe("ok");
      expect(text(nested(6, wrap))).not.toBe("ok");
    }
    // The list of words of the deepest value is the last container that the text may hold.
    const last = JSON.stringify(nested(5, (rule) => object({ next: rule })));
    expect(checkManifestJson(last.replace('["oak","pine"]', '[["oak"]]'))).toMatchObject({
      issues: [{ code: "depth", path: "manifest" }],
    });

    // Three containers are around a value of the screen: the card, the list and the screen.
    const deep = (containers: number) => {
      let value: unknown = 0;
      for (let left = containers; left > 0; left--) value = [value];
      return value;
    };
    const room = MAX_MANIFEST_DEPTH - 3;
    const { scene } = (nested(5, (rule) => object({ next: rule })).screens as Any[])[0] as Any;
    for (const place of ["title", "operations", "scenes", "other"])
      for (const around of [
        { ...screen, scene, [place]: deep(room + 1) },
        { [place]: deep(room + 1), scene },
      ])
        expect(text(card([around])), place).toBe("depth manifest");
    expect(text(card([{ ...screen, scene, other: deep(room) }]))).not.toBe("depth manifest");
    // The words `screens` and `scene` in another place give no room.
    for (const patch of [
      { scene },
      { screens: { list: { scene } } },
      { ui: [{ ...tab, scene }] },
      { data: { screens: [{ scene }] } },
    ])
      expect(text(card([screen], patch)), JSON.stringify(Object.keys(patch))).toBe(
        "depth manifest",
      );
  });

  it("asks only for consent questions of the same card, and names them to the owner", () => {
    const words = {
      question: "May we keep the notes?",
      explanation: "We use them for the panels.",
      decline: "Without them you can still order.",
      detail: "You can change your mind.",
      yes: "You said yes.",
      no: "You said no.",
    };
    const data = {
      adds: {
        recordTypes: ["panels.answer"],
        companyRecordTypes: ["panels.proof", "panels.state"],
      },
      companySchemas: {
        "panels.proof": { immutable: true },
        "panels.state": { publicFields: { use: "text", ref: "text", withdrawn: "boolean" } },
      },
      consentEvidence: {
        proof: "panels.proof",
        state: "panels.state",
        // A purpose can have no question of Weft.
        purposes: ["archive", "photos", "calls"],
        fields: { purpose: "use", proofRef: "ref", revoked: "withdrawn" },
      },
      consentRequests: Object.fromEntries(
        ["archive", "photos"].map((purpose) => [
          purpose,
          { version: "1", self: words, parent: words, soleParent: words },
        ]),
      ),
      grants: [{ resource: "panels.answer", op: "read", fields: ["value"] }],
      export: false,
      search: [],
    };
    const asks = (consents: unknown, patch: Any = { data }) =>
      card([{ ...screen, consents }], patch);
    const good = asks(["archive", "photos"]);
    expect(issue(good)).toBe("ok");
    expect(validate(good)).toBe(true);
    const { summary } = checkManifest(good) as { summary: { en: string; it: string } };
    expect(summary.en).toContain(
      'It can ask for: "panels.estimate@1". It can ask Weft to open the consent question for ' +
        '"archive" and "photos": the person answers on their own phone. What a person types there',
    );
    expect(summary.it).toContain(
      'Può chiedere a Weft di aprire la domanda di consenso per "archive" e "photos": la persona ' +
        "risponde dal proprio telefono.",
    );
    expect(JSON.stringify(checkManifest(card([screen], { data })))).not.toContain(
      "open the consent question",
    );
    expect(issue(asks(["archive", "calls"]))).toBe("reference manifest.screens[0].consents[1]");
    expect(issue(asks(["archive"], {}))).toBe("reference manifest.screens[0].consents[0]");
    for (const wrong of [[], ["archive", "archive"], ["a", "b", "c", "d", "e"], ["A"], "archive"]) {
      expect(issue(asks(wrong)), JSON.stringify(wrong)).not.toBe("ok");
      expect(validate(asks(wrong)), JSON.stringify(wrong)).toBe(false);
    }
  });

  it("finds text that could end or change the element around a file", () => {
    for (const text of ["</script>", "x</SCRIPT x", "<!--"])
      expect(screenFileProblem("script", text)).toBe(true);
    for (const text of ["</style>", "a</STYLE "])
      expect(screenFileProblem("style", text)).toBe(true);
    expect(screenFileProblem("script", "a < b; '</div>'")).toBe(false);
    expect(screenFileProblem("style", "a > b {}")).toBe(false);
  });
});
