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
      // Usage events only. They go to ab.chatgpt.com, which questions refuse.
      "-c",
      "analytics.enabled=false",
      // 0.179.0 still offers these tools with web search off. ChatGPT apps and
      // plugins load remote connectors from chatgpt.com. Unknown names fail.
      "--no-subagents",
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "--disable",
      "remote_plugin",
      "--disable",
      "image_generation",
      "--disable",
      "browser_use",
      "--disable",
      "browser_use_external",
      "--disable",
      "computer_use",
      "--disable",
      "in_app_browser",
      "--disable",
      "multi_agent",
      "--disable",
      "goals",
      "--disable",
      "tool_suggest",
      "--disable",
      "shell_tool",
      "--disable",
      "unified_exec",
      "--disable",
      "view_image",
      "--disable",
      "sleep_tool",
      "--disable",
      "hooks",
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
      // 1.0.116 ignores an empty --tools list and still offers x_search and
      // image tools. Remove every built-in tool by name.
      "--disallowed-tools",
      "run_terminal_command,read_file,search_replace,list_dir,grep,kill_command_or_subagent,todo_write,get_command_or_subagent_output,scheduler_create,scheduler_delete,scheduler_list,monitor,search_tool,use_tool,workflow,enter_plan_mode,exit_plan_mode,ask_user_question,send_feedback,send_subagent_message,image_gen,image_edit,image_to_video,reference_to_video,write,x_search",
      "--disable-web-search",
      "--no-subagents",
      "--no-memory",
      // No tool is offered, but the model can still try one. That costs a turn.
      // With one turn the program ends without an answer.
      "--max-turns",
      "3",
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
