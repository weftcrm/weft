// SPDX-License-Identifier: AGPL-3.0-only
// The browser keeps the first choice of a list in this property, and a reset of the form goes back
// to it. happy-dom resets from the attribute and does not have the property.
Object.defineProperty(HTMLOptionElement.prototype, "defaultSelected", {
  get(this: HTMLOptionElement) {
    return this.hasAttribute("selected");
  },
  set(this: HTMLOptionElement, on: boolean) {
    this.toggleAttribute("selected", on);
  },
});

export {};
