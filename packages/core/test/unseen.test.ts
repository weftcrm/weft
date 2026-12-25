// SPDX-License-Identifier: AGPL-3.0-only
// What a person may type, what is changed in silence, and what is refused.
import { expect, it } from "vitest";
import { requireSeen, requireSeenTrimmed, seenText, UnseenTextError } from "../src/unseen.ts";

const tags = (letters: string) =>
  [...letters].map((one) => String.fromCodePoint(0xe0000 + one.charCodeAt(0))).join("");
const END = "\u{E007F}";

it.each([
  ["a no-break space", "Oak\u00a0100"],
  ["a narrow no-break space", "Oak\u202f100"],
  ["an em space", "Oak\u2003100"],
  ["a thin space", "Oak\u2009100"],
  ["a space for figures", "Oak\u2007100"],
  ["the wide space of Japanese", "Oak\u3000100"],
])("makes an ordinary space of %s", (_, text) => {
  expect(seenText(text)).toBe("Oak 100");
});

it.each([
  ["ordinary text", "Oak 100"],
  ["an accent in one character and in two", "Caffè Caffe\u0300"],
  ["quotation marks, dashes and fractions", "Ø½″ – “A”"],
  ["another script", "木 80 किताब"],
  ["a heart with its selector", "Oak \u2764\ufe0f"],
  ["a phone drawn as text", "Oak \u260e\ufe0e"],
  ["a face without a selector", "Oak 😀"],
  ["a person with a profession", "Oak 👩\u200d⚕\ufe0f"],
  ["a family", "Oak 👨\u200d👩\u200d👧\u200d👦"],
  ["a joiner after a selector", "Oak 👁\ufe0f\u200d🗨\ufe0f"],
  ["the rainbow flag", "Oak 🏳\ufe0f\u200d🌈"],
  ["a skin tone", "Oak 👍🏽"],
  ["a joiner after a skin tone", "Oak 👩🏽\u200d🔧"],
  ["the flag of a country", "Oak 🇮🇹"],
  ["the flag of England", `Oak 🏴${tags("gbeng")}${END}`],
  ["the flag of Scotland", `Oak 🏴${tags("gbsct")}${END}`],
  ["the flag of Wales", `Oak 🏴${tags("gbwls")}${END}`],
  ["a keycap", "Oak 1\ufe0f\u20e3 #\ufe0f\u20e3"],
])("keeps %s", (_, text) => {
  expect(seenText(text)).toBe(text);
});

it.each([
  ["a selector after a letter", "Oak\ufe0f"],
  ["a selector after a digit", "Oak 1\ufe0f"],
  ["a selector at the start", "\ufe0fOak"],
  ["two selectors after an emoji", "Oak \u2764\ufe0f\ufe0f"],
  ["another selector after an emoji", "Oak \u2764\ufe01"],
  ["a joiner between letters", "O\u200dak"],
  ["a joiner after an emoji, with nothing next", "Oak 👩\u200d"],
  ["a joiner between an emoji and a letter", "👩\u200dOak"],
  ["a joiner between a letter and an emoji", "Oak\u200d👩"],
  ["two joiners between two emoji", "👩\u200d\u200d🔧"],
  ["the letters of a flag after a letter", `Oak${tags("gbeng")}${END}`],
  ["the letters of a flag after another emoji", `😀${tags("gbeng")}${END}`],
  ["the letters of a flag without an end", `🏴${tags("gbeng")}`],
  ["hidden words after a flag", `🏴${tags("hello")}${END}`],
  ["hidden words after the end of a flag", `🏴${tags("gbeng")}${END}${tags("a")}`],
  ["a space without width", "O\u200bak"],
  ["a word joiner", "O\u2060ak"],
  ["the mark at the start of a file", "\ufeffOak"],
  ["a soft hyphen", "O\u00adak"],
  ["a change of direction", "O\u202eak"],
  ["a blank letter", "O\u3164ak"],
  ["a blank pattern", "O\u2800ak"],
  ["a new line", "O\nak"],
  ["a line separator", "O\u2028ak"],
  ["the first half of a pair", "O\ud83dak"],
  ["the second half of a pair", "O\ude00ak"],
  ["a pair in the wrong order", "Oak \ude00\ud83d"],
  ["a character for private use", "O\ue000ak"],
  ["a character that does not exist, with a selector", "O\u{1FFFD}\ufe0fak"],
])("refuses %s", (_, text) => {
  expect(seenText(text)).toBeUndefined();
});

it("gives the text to save, or the field to type again without its text", () => {
  expect(requireSeen("Oak\u00a0100 \u2764\ufe0f", "title")).toBe("Oak 100 \u2764\ufe0f");
  const error = (() => {
    try {
      return requireSeen("Oak\u200b", "title");
    } catch (thrown) {
      return thrown;
    }
  })();
  expect(error).toBeInstanceOf(UnseenTextError);
  expect(error).toMatchObject({ code: "invisible", field: "title" });
  expect(String(error)).not.toContain("Oak");
});

it("cuts the spaces at the ends only after the check", () => {
  expect(requireSeenTrimmed(" \u00a0Oak\u2003100\t\r\n", "title")).toBe("Oak 100");
  expect(requireSeenTrimmed("Oak\r\n100", "note")).toBe("Oak  100");
  expect(requireSeenTrimmed(" \u3000\n", "note")).toBe("");
  // The trim of JavaScript would take these away in silence.
  for (const mark of ["\ufeff", "\u2028", "\u2029"])
    for (const text of [`${mark}Oak`, `Oak${mark}`, ` ${mark} Oak`, mark])
      expect(() => requireSeenTrimmed(text, "title"), JSON.stringify(text)).toThrow(
        UnseenTextError,
      );
});
