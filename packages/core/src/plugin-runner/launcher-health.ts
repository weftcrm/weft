// SPDX-License-Identifier: AGPL-3.0-only
import { RunnerError } from "./errors.ts";

/** After a cleanup that proved nothing, the launcher refuses at once for this long. */
export const RETRY_CLEANUP_MS = 10_000;

/** What one run may have left: its name, which is also the name of its container, and its folder. */
export type Leftovers = ReadonlyMap<string, string>;

/**
 * Whether the launcher may run code. A cleanup that is not proved closes it. The next request
 * repeats the cleanup, and only the proof that nothing is left opens it again.
 */
export class LauncherHealth {
  readonly #clean: (left: Leftovers) => Promise<void>;
  readonly #log: (line: string) => void;
  readonly #left = new Map<string, string>();
  #closedAt: number | undefined;
  #retryAt = 0;
  #cleaning: Promise<void> | undefined;

  /** `clean` removes what these runs left, and throws unless it proved that nothing is left. */
  constructor(clean: (left: Leftovers) => Promise<void>, log: (line: string) => void) {
    this.#clean = clean;
    this.#log = log;
  }

  /** The cleanup of this run was not proved. */
  close(name: string, directory: string): void {
    this.#left.set(name, directory);
    if (this.#closedAt !== undefined) return;
    this.#closedAt = Date.now();
    this.#retryAt = 0;
    this.#log("closed: the cleanup of a run was not proved. The next request repeats it");
  }

  get open(): boolean {
    return this.#closedAt === undefined;
  }

  /** For a run under a turn that is already open: it never waits for a cleanup. */
  requireOpen(): void {
    if (!this.open) throw new RunnerError("runner_unavailable");
  }

  /** For a request that may lead to a cleanup. Refuses while the last one is too recent. */
  requireHope(): void {
    if (this.#closedAt !== undefined && Date.now() < this.#retryAt)
      throw new RunnerError("runner_unavailable");
  }

  /** Call it only when no run is active. Requests that come together share one cleanup. */
  async recover(): Promise<void> {
    if (this.#closedAt === undefined) return;
    this.requireHope();
    this.#cleaning ??= this.#repeat(this.#closedAt).finally(() => {
      this.#cleaning = undefined;
    });
    await this.#cleaning;
  }

  async #repeat(closedAt: number): Promise<void> {
    try {
      await this.#clean(this.#left);
    } catch {
      this.#retryAt = Date.now() + RETRY_CLEANUP_MS;
      throw new RunnerError("runner_unavailable");
    }
    this.#left.clear();
    this.#closedAt = undefined;
    this.#log(`works again after ${Math.ceil((Date.now() - closedAt) / 1_000)} s`);
  }
}
