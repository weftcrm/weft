// SPDX-License-Identifier: AGPL-3.0-only
// The pending state of a form whose submit button sits outside it, kept free of
// React so tests can drive it.

/** The event FormPending sends on its form when the pending state changes. */
export const PENDING = "weft:pending";

/**
 * Follows one form: its submit marks it busy at once, and FormPending reports
 * when the answer has arrived. A press of the outside button while busy is
 * refused, even before the next render disables the button.
 */
export function watchForm(form: EventTarget, show: (pending: boolean) => void) {
  let busy = false;
  const sent = () => {
    busy = true;
    show(true);
  };
  const changed = (event: Event) => {
    busy = (event as CustomEvent<boolean>).detail === true;
    show(busy);
  };
  form.addEventListener("submit", sent);
  form.addEventListener(PENDING, changed);
  return {
    press(event: { preventDefault(): void }) {
      if (busy) event.preventDefault();
    },
    stop() {
      form.removeEventListener("submit", sent);
      form.removeEventListener(PENDING, changed);
    },
  };
}
