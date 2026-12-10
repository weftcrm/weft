// SPDX-License-Identifier: AGPL-3.0-only
// The browser test of password reset (S08) handles a live reset token. A
// failing Playwright matcher prints what it received: toHaveURL prints the
// address of the page, toHaveText and toContainText its text, and toBe or
// toEqual the value it was given, a link or a token included. So that test
// asserts only through two helpers whose types take a fixed label and a boolean
// or a count: check(label, actual, expected) and until(label, holds), which
// polls its own boolean check. It counts page errors instead of keeping them.
//
// This guard parses the file with TypeScript and reads its syntax nodes, so
// comments, strings and formatting cannot hide anything from it. It fails on:
// - an import of a module not listed here, an import of Playwright that is not
//   the exact one (expect bound by its own name, no alias, no namespace), a
//   dynamic import or a require;
// - the name expect anywhere outside the bodies of check and until (an alias,
//   test.expect, a property or a variable of that name);
// - helpers whose heads or bodies changed, a second declaration of check or
//   until, or either used as a value instead of called;
// - a call of check or until whose label is not one whole string literal (a
//   concatenation or a template with a value is refused);
// - a page error that is kept, or read in any way but counted.
// A later edit thus cannot hand a matcher a raw value.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@typescript/typescript6";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const RESET = join(HERE, "../../../apps/web/test/browser/reset.browser.test.ts");

/** The modules the reset browser test may import. */
const MODULES = new Set([
  "node:crypto",
  "@playwright/test",
  "@weft/core",
  "@weft/core/testing",
  "better-auth/crypto",
  "pg",
]);

/** What the file may take from Playwright, each by its own name. */
const PLAYWRIGHT = new Set(["expect", "test", "Page", "Locator"]);

/** The two helpers, as the reset browser test must declare them (without spaces). */
const HELPERS = new Map([
  [
    "check",
    {
      head: "function check(label: string, actual: boolean | number, expected: boolean | number): void",
      body: /^\{expect\(actual,label\)\.toBe\(expected\);\}$/,
    },
  ],
  [
    "until",
    {
      head: "async function until(label: string, holds: () => Promise<boolean> | boolean): Promise<void>",
      body: /^\{awaitexpect\.poll\(async\(\)=>\{try\{returnawaitholds\(\);\}catch\{returnfalse;\}\},\{message:label,timeout:[\d_]+\}\)\.toBe\(true\);\}$/,
    },
  ],
]);

/** `text` without spaces and trailing commas, so formatting does not matter. */
const squeeze = (text: string) => text.replace(/\s+/g, "").replace(/,([)}\]])/g, "$1");

/** Whether `node` is a string literal as a whole, with no value inside. */
const fixedText = (node: ts.Node | undefined) =>
  node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node));

/** What in `source` could hand a reporter a value of the page: empty when nothing. */
function printingAssertions(source: string): string[] {
  const file = ts.createSourceFile("reset.browser.test.ts", source, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  const helpers = new Map<string, ts.FunctionDeclaration>();

  // Imports: listed modules only, and the exact Playwright one.
  let playwright = 0;
  for (const statement of file.statements) {
    if (ts.isImportEqualsDeclaration(statement)) found.add("an import that is not approved");
    if (ts.isExportDeclaration(statement)) found.add("an import that is not approved");
    if (!ts.isImportDeclaration(statement)) continue;
    const from = ts.isStringLiteral(statement.moduleSpecifier)
      ? statement.moduleSpecifier.text
      : "";
    if (!MODULES.has(from)) found.add("an import that is not approved");
    if (from !== "@playwright/test") continue;
    playwright++;
    const clause = statement.importClause;
    const named = clause?.namedBindings;
    const exact =
      clause !== undefined &&
      !clause.isTypeOnly &&
      clause.name === undefined &&
      named !== undefined &&
      ts.isNamedImports(named) &&
      named.elements.every(
        (element) => element.propertyName === undefined && PLAYWRIGHT.has(element.name.text),
      ) &&
      named.elements.some((element) => element.name.text === "expect" && !element.isTypeOnly);
    if (!exact) found.add("not the exact import of Playwright's expect");
  }
  if (playwright !== 1) found.add("not the exact import of Playwright's expect");

  // The helpers: one top-level declaration each, with the head and body set above.
  for (const statement of file.statements) {
    if (!ts.isFunctionDeclaration(statement) || statement.name === undefined) continue;
    const name = statement.name.text;
    const helper = HELPERS.get(name);
    if (helper === undefined || helpers.has(name)) continue;
    helpers.set(name, statement);
    const body = statement.body;
    const head = body ? source.slice(statement.getStart(file), body.getStart(file)) : "";
    if (body === undefined || squeeze(head) !== squeeze(helper.head)) {
      found.add(`the helper ${name} changed`);
    } else if (!helper.body.test(squeeze(body.getText(file)))) {
      found.add(`the helper ${name} changed`);
    }
  }
  for (const name of HELPERS.keys()) {
    if (!helpers.has(name)) found.add(`the helper ${name} is missing`);
  }
  const bodies = [...helpers.values()].flatMap((helper) => (helper.body ? [helper.body] : []));
  const inHelper = (node: ts.Node) =>
    bodies.some((body) => node.pos >= body.pos && node.end <= body.end);

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      const name = node.text;
      const parent = node.parent;
      if (name === "expect" && !inHelper(node)) {
        const imported =
          ts.isImportSpecifier(parent) && parent.name === node && parent.propertyName === undefined;
        if (!imported) found.add("expect outside check and until");
      }
      if (HELPERS.has(name)) {
        const declared = helpers.get(name)?.name === node;
        const called = ts.isCallExpression(parent) && parent.expression === node;
        if (!declared && !called) found.add(`${name} declared again or used as a value`);
      }
      if (name === "require" && !ts.isPropertyAccessExpression(parent)) {
        found.add("an import that is not approved");
      }
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        found.add("an import that is not approved");
      }
      const callee = node.expression;
      if (ts.isIdentifier(callee) && HELPERS.has(callee.text) && !fixedText(node.arguments[0])) {
        found.add(`${callee.text} with a label that is not a fixed text`);
      }
    }
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text === "pageerror"
    ) {
      const call = node.parent;
      const handler = ts.isCallExpression(call) ? call.arguments[1] : undefined;
      const counted =
        ts.isCallExpression(call) &&
        call.arguments[0] === node &&
        ts.isPropertyAccessExpression(call.expression) &&
        call.expression.name.text === "on" &&
        handler !== undefined &&
        (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) &&
        handler.parameters.length === 0;
      if (!counted) found.add("a kept page error");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return [...found];
}

describe("browser assertions of password reset", () => {
  it("go only through check and until, with fixed labels and booleans or counts", () => {
    const source = readFileSync(RESET, "utf8");
    const found = printingAssertions(source);
    expect(found.join(", "), "assertions that could print a value of the page").toBe("");
    expect(/\bcheck\("/.test(source), "the file asserts").toBe(true);
  });

  it("find each form that would print a value of the page, toBe with a raw value included", () => {
    const playwright = 'import { expect, type Page, test } from "@playwright/test";';
    const helpers = [
      "function check(label: string, actual: boolean | number, expected: boolean | number): void {",
      "  expect(actual, label).toBe(expected);",
      "}",
      "async function until(label: string, holds: () => Promise<boolean> | boolean): Promise<void> {",
      "  await expect.poll(async () => { try { return await holds(); } catch { return false; } },",
      "    { message: label, timeout: 15_000 }).toBe(true);",
      "}",
    ].join("\n");
    const flagged = (line: string, imports = playwright) =>
      printingAssertions(`${imports}\n${helpers}\n${line}`).join(", ");
    expect(flagged('check("jobs", issued, 1);'), "a fixed label and a count").toBe("");
    expect(flagged('page.on("pageerror", () => { errors++; });'), "a counted error").toBe("");
    expect(flagged("expect(link).toBe(expected);")).toBe("expect outside check and until");
    expect(flagged('expect(link === x, "label").toBe(true);')).toBe(
      "expect outside check and until",
    );
    expect(flagged("await expect(page).toHaveURL(/x/);")).toBe("expect outside check and until");
    expect(flagged("test.expect(link).toBe(x);")).toBe("expect outside check and until");
    expect(flagged("const { expect: e } = test; e(link).toBe(x);")).toBe(
      "expect outside check and until",
    );
    // An aliased matcher, also next to the expect the helpers use.
    expect(
      flagged(
        "assert(link).toBe(x);",
        'import { expect as assert, test } from "@playwright/test";',
      ),
    ).toBe("not the exact import of Playwright's expect, expect outside check and until");
    expect(
      flagged(
        "assert(link).toBe(x);",
        'import { expect, expect as assert, test } from "@playwright/test";',
      ),
    ).toBe("not the exact import of Playwright's expect, expect outside check and until");
    expect(
      flagged("pw.expect(link).toBe(x);", `${playwright}\nimport * as pw from "@playwright/test";`),
    ).toBe("not the exact import of Playwright's expect, expect outside check and until");
    expect(
      flagged("assert(link).toBe(x);", `${playwright}\nimport { expect as assert } from "vitest";`),
    ).toBe("an import that is not approved, expect outside check and until");
    expect(
      flagged('const { expect: assert } = await import("@playwright/test"); assert(link);'),
    ).toBe("expect outside check and until, an import that is not approved");
    // Labels: one whole string literal.
    expect(flagged("check(label, ok, true);")).toBe("check with a label that is not a fixed text");
    expect(flagged('check("jobs " + link, ok, true);')).toBe(
      "check with a label that is not a fixed text",
    );
    expect(flagged("until(`at \u0024{link}`, () => true);")).toBe(
      "until with a label that is not a fixed text",
    );
    expect(flagged("const say = check; say(link, ok, true);")).toBe(
      "check declared again or used as a value",
    );
    // Page errors: counted only.
    expect(flagged('page.on("pageerror", (error) => errors.push(error.message));')).toBe(
      "a kept page error",
    );
    expect(flagged('const error = await page.waitForEvent("pageerror");')).toBe(
      "a kept page error",
    );
    // The helpers themselves.
    const loosened = helpers.replace("actual: boolean | number", "actual: unknown");
    expect(printingAssertions(`${playwright}\n${loosened}`).join(", ")).toBe(
      "the helper check changed",
    );
    const widened = helpers.replace(
      "expect(actual, label).toBe(expected);",
      "expect(actual, label).toEqual(expected);",
    );
    expect(printingAssertions(`${playwright}\n${widened}`).join(", ")).toBe(
      "the helper check changed",
    );
    expect(printingAssertions(playwright).join(", ")).toBe(
      "the helper check is missing, the helper until is missing",
    );
  });
});
