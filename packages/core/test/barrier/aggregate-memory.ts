// SPDX-License-Identifier: AGPL-3.0-only

export function memoryStop(outcome: string): boolean {
  return outcome === "memory_limit" || outcome === "plugin_killed";
}

export async function checkAggregateMemory(
  run: () => Promise<string>,
  counter: (file: string, key: string) => Promise<number>,
) {
  // Prove the same workload fits one container independently of victim selection.
  if ((await run()) !== "complete") throw new Error("aggregate_memory_control_failed");

  const oom = await counter("memory.events.local", "oom");
  const groupKills = await counter("memory.events.local", "oom_group_kill");
  const kills = await counter("memory.events", "oom_kill");
  const outcomes = await Promise.all([run(), run(), run()]);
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
