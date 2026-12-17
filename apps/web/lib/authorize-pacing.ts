// SPDX-License-Identifier: AGPL-3.0-only

/** Admission bounds this queue. Only a dispatch consumes a time slot. */
export function authorizePacing(rate: number) {
  const waiting = new Set<() => void>();
  let next = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function pump() {
    timer = undefined;
    const dispatch = waiting.values().next().value;
    if (!dispatch) return;
    const now = performance.now();
    if (now < next) {
      timer = setTimeout(pump, Math.ceil(next - now));
      return;
    }
    waiting.delete(dispatch);
    next = now + 1000 / rate;
    dispatch();
    if (waiting.size) pump();
  }
  return (dispatch: () => void) => {
    waiting.add(dispatch);
    if (!timer) pump();
    return () => waiting.delete(dispatch);
  };
}
