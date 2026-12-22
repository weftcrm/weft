// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { personalPrograms as commands, type PersonalProvider } from "./programs.ts";

// The future shell supplies trusted executable paths and a private OS profile.
// Every command starts in a fresh empty directory outside the credential profile.
// The shell must enforce filesystem and network isolation independently of flags.
// Never call this adapter from the web server or accept paths from a form.
export function desktopAccount(provider: PersonalProvider, executable: string, profile: string) {
  if (!isAbsolute(executable) || !isAbsolute(profile)) throw new Error("desktop_path");
  const env: NodeJS.ProcessEnv = { HOME: profile, USERPROFILE: profile };
  for (const name of [
    "PATH",
    "SystemRoot",
    "LANG",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  async function run(args: readonly string[], timeout = 10000) {
    const cwd = await mkdtemp(join(tmpdir(), "weft-work-"));
    try {
      return await new Promise<boolean>((resolve) => {
        const child = spawn(executable, args, {
          env,
          cwd,
          shell: false,
          stdio: "ignore",
          timeout,
          killSignal: "SIGKILL",
        });
        child.on("error", () => resolve(false));
        child.on("close", (code) => resolve(code === 0));
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  return {
    available: () => run(["--version"]),
    connected: async () => commands[provider].statusVerified && run(commands[provider].status),
    async connect() {
      return (
        commands[provider].statusVerified &&
        (await run(commands[provider].connect, 180000)) &&
        (await run(commands[provider].status))
      );
    },
    async disconnect() {
      return run(commands[provider].disconnect);
    },
  };
}
