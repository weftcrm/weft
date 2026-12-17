// SPDX-License-Identifier: AGPL-3.0-only
import { MAX_CONCURRENT_PLUGINS } from "../../src/plugin-runner/protocol.ts";

export function memoryStop(outcome: string): boolean {
  return outcome === "memory_limit" || outcome === "plugin_killed";
}

export async function checkAggregateMemory(
  run: (beforeStart?: () => Promise<void>) => Promise<string>,
  counter: (file: string, key: string) => Promise<number>,
) {
  // Prove the same workload fits one container independently of victim selection.
  if ((await run()) !== "complete") throw new Error("aggregate_memory_control_failed");

  const oom = await counter("memory.events.local", "oom");
  const groupKills = await counter("memory.events.local", "oom_group_kill");
  const kills = await counter("memory.events", "oom_kill");
  // Hold the payloads until all brokers are ready. An early launch failure must
  // release the remaining workers too, so teardown never waits on a missing peer.
  let ready = 0;
  let release!: () => void;
  const start = new Promise<void>((resolve) => {
    release = resolve;
  });
  function beforeStart() {
    if (++ready === MAX_CONCURRENT_PLUGINS) release();
    return start;
  }
  const outcomes = await Promise.all(
    Array.from({ length: MAX_CONCURRENT_PLUGINS }, () => run(beforeStart).finally(release)),
  );
  if (ready !== MAX_CONCURRENT_PLUGINS) throw new Error("aggregate_memory_start_failed");
  if (outcomes.some((result) => result !== "complete" && !memoryStop(result))) {
    throw new Error("aggregate_memory_unexpected_outcome");
  }
  const stopped = outcomes.filter(memoryStop).length;
  if (!stopped) throw new Error("aggregate_memory_no_stop");

  // The slice hits its own limit. Kills are charged to the victim containers,
  // and concurrent allocations can leave any number of survivors, including zero.
  if (!((await counter("memory.events.local", "oom")) > oom)) {
    throw new Error("aggregate_memory_no_slice_oom");
  }
  if ((await counter("memory.events.local", "oom_group_kill")) !== groupKills) {
    throw new Error("aggregate_memory_slice_group_kill");
  }
  const victims = (await counter("memory.events", "oom_kill")) - kills;
  if (!(victims >= stopped)) {
    throw new Error("aggregate_memory_missing_kills");
  }
}
