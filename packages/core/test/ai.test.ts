// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from "vitest";
import { routeAi } from "../src/ai/router.ts";

it("defaults to Europe, requires US acknowledgement and blocks health transfers", async () => {
  const send = vi.fn(async () => ({ value: "ok", cost: 0 }));
  const request = {
    payment: { kind: "own-key" },
    provider: { id: "example-us", region: "US", send },
    selectedProvider: "example-us",
    health: false,
  } as const;
  await expect(routeAi(request)).rejects.toThrow("ai_policy");
  await expect(routeAi({ ...request, selected: "US" })).rejects.toThrow("ai_policy");
  await expect(
    routeAi({
      ...request,
      selected: "US",
      acknowledged: true,
      health: true,
      authorizeHealth: async () => true,
    }),
  ).rejects.toThrow("ai_policy");
  await expect(
    routeAi({ ...request, selected: "US", acknowledged: true, selectedProvider: "another" }),
  ).rejects.toThrow("ai_policy");
  expect(send).not.toHaveBeenCalled();
  expect(await routeAi({ ...request, selected: "US", acknowledged: true })).toBe("ok");
  expect(await routeAi({ ...request, provider: { region: "EU", send } })).toBe("ok");
  const personal = { kind: "personal", connectionActive: async () => true } as const;
  await expect(routeAi({ ...request, payment: personal, health: true })).rejects.toThrow(
    "ai_policy",
  );
  await expect(
    routeAi({ ...request, payment: { ...personal, connectionActive: async () => false } }),
  ).rejects.toThrow("ai_policy");
  expect(
    await routeAi({
      ...request,
      payment: personal,
      health: true,
      authorizeHealth: async () => true,
    }),
  ).toBe("ok");
  expect(
    await routeAi({ ...request, payment: { kind: "local" }, provider: { region: "local", send } }),
  ).toBe("ok");
});

it("reserves before dispatch, never retries an uncertain call and settles the reported cost", async () => {
  const budget = { reserve: vi.fn(async () => true), settle: vi.fn(async () => true) };
  const send = vi.fn(async () => ({ value: "ok", cost: 3 }));
  const request = {
    payment: { kind: "credits", budget, id: "request", maximum: 5 },
    provider: { region: "EU", send },
    health: false,
  } as const;
  budget.reserve.mockResolvedValueOnce(false);
  await expect(routeAi(request)).rejects.toThrow("ai_budget");
  expect(send).not.toHaveBeenCalled();
  send.mockRejectedValueOnce(new Error("offline"));
  await expect(routeAi(request)).rejects.toThrow("offline");
  expect(send).toHaveBeenCalledTimes(1);
  expect(budget.settle).not.toHaveBeenCalled();
  expect(await routeAi({ ...request, payment: { ...request.payment, id: "second" } })).toBe("ok");
  expect(budget.settle).toHaveBeenCalledWith("second", 3);
});

it("runs official login commands in a private desktop profile with no inherited API keys", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { desktopAccount } = await import("../src/ai/desktop.ts");
  const profile = await mkdtemp(join(tmpdir(), "personal-"));
  try {
    vi.stubEnv("OPENAI_API_KEY", "synthetic");
    for (const [provider, login, status, logout] of [
      ["Claude", "auth login", "auth status", "auth logout"],
      ["Gemini", "login", "login --status", "logout"],
      ["OpenAI", "login", "login status", "logout"],
      ["Grok", "login", "models", "logout"],
    ] as const) {
      const path = join(profile, provider);
      await writeFile(
        path,
        `#!/usr/bin/env node
const fs=require("node:fs");
const action=process.argv.slice(2).join(" ");
if(process.env.OPENAI_API_KEY || fs.realpathSync(process.env.HOME)===process.cwd() || fs.readdirSync(".").length)process.exit(1);
process.chdir(process.env.HOME);
if(action===${JSON.stringify(login)})fs.writeFileSync("active","yes");
else if(action===${JSON.stringify(status)})process.exit(fs.existsSync("active")?0:1);
else if(action===${JSON.stringify(logout)})fs.unlinkSync("active");
else if(action!=="--version")process.exit(1);
`,
        { mode: 0o700 },
      );
      const cli = desktopAccount(provider, path, profile);
      expect(await cli.available()).toBe(true);
      expect(await cli.connected()).toBe(false);
      expect(await cli.connect()).toBe(provider !== "Grok");
      if (provider === "Grok") continue;
      expect(await cli.disconnect()).toBe(true);
      expect(await cli.connected()).toBe(false);
    }
    expect(await desktopAccount("Claude", join(profile, "missing"), profile).available()).toBe(
      false,
    );
  } finally {
    vi.unstubAllEnvs();
    await rm(profile, { recursive: true, force: true });
  }
});

it("keeps remote login and stdin-only prompt arguments in the official registry", async () => {
  const { personalPrograms: p } = await import("../src/ai/programs.ts");
  expect(p.Claude.remoteConnect).toEqual(["auth", "login"]);
  expect(p.Gemini.remoteConnect).toEqual(["login", "--no-browser"]);
  for (const entry of [p.OpenAI, p.Grok])
    expect(entry.remoteConnect).toEqual(["login", "--device-auth"]);
  for (const entry of Object.values(p)) expect(entry.prompt).toBe("stdin");
  expect(p.Claude.ask).toEqual([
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
  ]);
  expect(p.Gemini.ask).toEqual(["-p", "--disable-slash-commands", "--sandbox"]);
  expect(p.OpenAI.ask).toEqual([
    "exec",
    "--sandbox",
    "read-only",
    "--ephemeral",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "-c",
    'web_search="disabled"',
    "-c",
    "analytics.enabled=false",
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
  ]);
  expect(p.Grok.ask).toEqual([
    "-p",
    "--disallowed-tools",
    [
      "run_terminal_command",
      "read_file",
      "search_replace",
      "list_dir",
      "grep",
      "kill_command_or_subagent",
      "todo_write",
      "get_command_or_subagent_output",
      "scheduler_create",
      "scheduler_delete",
      "scheduler_list",
      "monitor",
      "search_tool",
      "use_tool",
      "workflow",
      "enter_plan_mode",
      "exit_plan_mode",
      "ask_user_question",
      "send_feedback",
      "send_subagent_message",
      "image_gen",
      "image_edit",
      "image_to_video",
      "reference_to_video",
      "write",
      "x_search",
    ].join(","),
    "--disable-web-search",
    "--no-subagents",
    "--no-memory",
    "--max-turns",
    "3",
  ]);
  expect(p.Gemini.questions).toBe(false);
  expect(p.Grok.statusVerified).toBe(false);
  expect(
    Object.values(p)
      .filter((entry) => entry.toolsDisabled)
      .map((entry) => entry.program),
  ).toEqual(["claude"]);
});

it("sends account operations over HTTP for every program but only probes Claude", async () => {
  const { createServer } = await import("node:http");
  const { personalInstallation } = await import("../src/ai/personal.ts");
  const seen: string[] = [];
  const fixture = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers.authorization !== "Bearer fixture") {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { operation, provider } = JSON.parse(body);
    seen.push(provider + "/" + operation);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ state: operation === "disconnect" ? "available" : "connected" }));
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  try {
    const address = fixture.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTP fixture");
    vi.stubEnv("WEFT_AI_EXECUTOR_URL", "http://127.0.0.1:" + address.port);
    vi.stubEnv("WEFT_AI_EXECUTOR_KEY", "fixture");
    const executor = personalInstallation().official;
    if (!executor) throw new Error("Missing transport");
    const limits = {
      timeoutMs: 30000,
      memoryMiB: 1024,
      processes: 32,
      diskMiB: 512,
      outputBytes: 65536,
    } as const;
    for (const provider of ["Claude", "Gemini", "OpenAI", "Grok"] as const) {
      for (const operation of ["connect", "status", "probe", "disconnect"] as const) {
        const blocked = operation === "probe" && provider !== "Claude";
        const reply = await executor.run(
          { version: 1, directory: "a".repeat(64), provider, operation, limits },
          AbortSignal.timeout(2000),
        );
        expect(reply).toEqual({
          state: blocked ? "unavailable" : operation === "disconnect" ? "available" : "connected",
        });
        expect(seen.splice(0)).toEqual(blocked ? [] : [provider + "/" + operation]);
      }
    }
  } finally {
    vi.unstubAllEnvs();
    fixture.close();
  }
});
