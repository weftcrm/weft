// SPDX-License-Identifier: AGPL-3.0-only
import { readFile } from "node:fs/promises";
import { arch, release } from "node:os";
import { type HostFacts, hostFactNames, type requireTargetBarrier } from "./gate.ts";
import { docker } from "./linux.ts";
import { validBrokerUid } from "./target-profile.ts";

export async function readHostFacts(): Promise<HostFacts> {
  const version = (value: string) =>
    /^v?([0-9]+\.[0-9]+(?:\.[0-9]+)?)/.exec(value)?.[1] ?? "unavailable";
  const sysctl = async (path: string) => {
    const value = (await readFile(`/proc/sys/kernel/${path}`, "utf8").catch(() => "")).trim();
    return /^[0-3]$/.test(value) ? value : "unavailable";
  };
  const os = /^PRETTY_NAME="([a-zA-Z0-9 .()]+)"$/m.exec(await readFile("/etc/os-release", "utf8"));
  const info = JSON.parse(await docker(["info", "--format", "{{json .}}"]));
  const security: string[] = info.SecurityOptions ?? [];
  const available = (await readFile("/sys/fs/cgroup/cgroup.controllers", "utf8")).trim().split(" ");
  return {
    os: os?.[1] ?? "Linux",
    kernel: version(release()),
    arch: arch(),
    docker: version(info.ServerVersion ?? ""),
    compose: version(await docker(["compose", "version", "--short"])),
    cgroup:
      info.CgroupVersion === "2" && info.CgroupDriver === "systemd" ? "v2 systemd" : "unsupported",
    controllers:
      ["cpu", "memory", "pids"].filter((entry) => available.includes(entry)).join(" ") ||
      "unavailable",
    apparmor: security.includes("name=apparmor") ? "enabled" : "unavailable",
    seccomp: security.includes("name=seccomp,profile=builtin") ? "builtin" : "unsupported",
    noNewPrivileges: security.includes("name=no-new-privileges")
      ? "daemon default"
      : "per container",
    yama: await sysctl("yama/ptrace_scope"),
    unprivilegedUserns: await sysctl("apparmor_restrict_unprivileged_userns"),
    node: process.versions.node,
  };
}

export function checkTargetConfiguration(
  report: Awaited<ReturnType<typeof requireTargetBarrier>>,
  host: HostFacts | undefined,
  identities: { brokerUid: number; coreGroup: number; brokerGroup: number },
) {
  if (
    !host ||
    !validBrokerUid(identities.brokerUid) ||
    identities.brokerUid !== report.brokerUid ||
    identities.coreGroup !== report.brokerUid + 4 ||
    identities.brokerGroup !== report.brokerUid + 5 ||
    hostFactNames.some((fact) => host[fact] !== report.host[fact])
  )
    return "barrier_report_mismatch" as const;
  return report.limits;
}
