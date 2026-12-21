// SPDX-License-Identifier: AGPL-3.0-only
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { personalProviders } from "./personal.ts";

// The future shell supplies trusted executable paths and a private OS profile.
// Never call this adapter from the web server or accept paths from a form.
const commands = {
  Claude: {
    status: ["auth", "status"],
    connect: ["auth", "login"],
    disconnect: ["auth", "logout"],
  },
  Gemini: { status: ["login", "--status"], connect: ["login"], disconnect: ["logout"] },
  OpenAI: { status: ["login", "status"], connect: ["login"], disconnect: ["logout"] },
} as const;

export function desktopAccount(
  provider: (typeof personalProviders)[number],
  executable: string,
  profile: string,
) {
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
    return new Promise<boolean>((resolve) => {
      const child = spawn(executable, args, {
        env,
        cwd: profile,
        shell: false,
        stdio: "ignore",
        timeout,
        killSignal: "SIGKILL",
      });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
  }
  return {
    available: () => run(["--version"]),
    connected: () => run(commands[provider].status),
    async connect() {
      return (
        (await run(commands[provider].connect, 180000)) && (await run(commands[provider].status))
      );
    },
    async disconnect() {
      return run(commands[provider].disconnect);
    },
  };
}
