// SPDX-License-Identifier: AGPL-3.0-only
/** Trusted static registry shared by desktop and the isolated executor.
 * ask is an argument list only. Write the entire prompt to stdin.
 * A false toolsDisabled requires independent confinement proof before use.
 * Requests name a provider only. Never accept executable paths or arguments over HTTP. */
export const personalPrograms = {
  Claude: {
    questions: true,
    remoteConnect: ["auth", "login"],
    ask: [
      "-p",
      "--tools",
      "",
      "--disallowedTools",
      "mcp__*",
      "--strict-mcp-config",
      "--disable-slash-commands",
      "--no-session-persistence",
      "--output-format",
      "json",
    ],
    toolsDisabled: true,
    prompt: "stdin",
    statusVerified: true,
    label: "Claude",
    program: "claude",
    status: ["auth", "status"],
    connect: ["auth", "login"],
    disconnect: ["auth", "logout"],
  },
  Gemini: {
    questions: false,
    remoteConnect: ["login", "--no-browser"],
    ask: ["-p", "--disable-slash-commands", "--sandbox"],
    toolsDisabled: false,
    prompt: "stdin",
    statusVerified: true,
    label: "Gemini",
    program: "agy",
    status: ["login", "--status"],
    connect: ["login"],
    disconnect: ["logout"],
  },
  OpenAI: {
    questions: true,
    remoteConnect: ["login", "--device-auth"],
    ask: [
      "exec",
      "--sandbox",
      "read-only",
      "--ephemeral",
      "--skip-git-repo-check",
      "--ignore-user-config",
      "-c",
      'web_search="disabled"',
      "-",
    ],
    toolsDisabled: false,
    prompt: "stdin",
    statusVerified: true,
    label: "ChatGPT",
    program: "codex",
    status: ["login", "status"],
    connect: ["login"],
    disconnect: ["logout"],
  },
  Grok: {
    questions: true,
    remoteConnect: ["login", "--device-auth"],
    ask: [
      "-p",
      "--tools",
      "",
      "--disable-web-search",
      "--no-subagents",
      "--no-memory",
      "--max-turns",
      "1",
    ],
    toolsDisabled: false,
    prompt: "stdin",
    statusVerified: false,
    label: "Grok",
    program: "grok",
    status: ["models"],
    connect: ["login"],
    disconnect: ["logout"],
  },
} as const;
export type PersonalProvider = keyof typeof personalPrograms;
export const personalProviders = Object.keys(personalPrograms) as PersonalProvider[];

export function personalQuestionsEnabled(provider: PersonalProvider) {
  const program = personalPrograms[provider];
  return program?.statusVerified === true && program.toolsDisabled === true;
}
