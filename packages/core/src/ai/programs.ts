// SPDX-License-Identifier: AGPL-3.0-only
/** Trusted static registry shared by desktop and the isolated executor.
 * Requests name a provider only. Never accept executable paths or arguments over HTTP. */
export const personalPrograms = {
  Claude: {
    label: "Claude",
    program: "claude",
    status: ["auth", "status"],
    connect: ["auth", "login"],
    disconnect: ["auth", "logout"],
  },
  Gemini: {
    label: "Gemini",
    program: "agy",
    status: ["login", "--status"],
    connect: ["login"],
    disconnect: ["logout"],
  },
  OpenAI: {
    label: "ChatGPT",
    program: "codex",
    status: ["login", "status"],
    connect: ["login"],
    disconnect: ["logout"],
  },
  Grok: {
    label: "Grok",
    program: "grok",
    status: ["whoami"],
    connect: ["login"],
    disconnect: ["logout"],
  },
} as const;
export type PersonalProvider = keyof typeof personalPrograms;
export const personalProviders = Object.keys(personalPrograms) as PersonalProvider[];
