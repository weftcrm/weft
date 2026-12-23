// SPDX-License-Identifier: AGPL-3.0-only
// The terminal reporter of a sealed browser run (scripts/playwright.config.mjs):
// it prints nothing. Playwright adds a terminal reporter of its own when none
// is configured, and that one prints a failed test's text attachments, its
// output and its source into the log. This one says it owns the terminal, so
// Playwright adds none. Only run-tests.mjs prints the filtered JSON report.
export default class SilentReporter {
  // Playwright's JSON lacks assertion and browser steps. Record only successful
  // completions, excluding teardown (which also runs after a timeout).
  last = new WeakMap();

  onStepEnd(_test, result, step) {
    if (step.error || !step.location || !["test.step", "pw:api", "expect"].includes(step.category))
      return;
    for (let parent = step.parent; parent; parent = parent.parent) {
      if (parent.category === "hook" || parent.category === "fixture") return;
    }
    this.last.set(result, step);
  }

  onTestEnd(_test, result) {
    const step = this.last.get(result);
    if (result.status !== "timedOut" || !step) return;
    result.annotations.push({
      type: `last-completed-${step.category}`,
      location: step.location,
      // Only fixed source literals may pass run-tests.mjs. Browser operation
      // titles and matcher descriptions can include page content.
      description: step.category === "test.step" ? step.title : undefined,
    });
  }

  printsToStdio() {
    return true;
  }
}
