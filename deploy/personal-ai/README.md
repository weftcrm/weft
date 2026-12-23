# Personal AI executor

Optional separate Compose project. Weft starts without it. Use a dedicated Linux x86-64 machine or a separate project on the Weft host, Docker Engine with Compose v2 or later, cgroup v2, Linux 6.7+ with Landlock ABI 4 enabled, OpenSSL, curl and GNU tar. Use a trusted build checkout and encrypted host storage. Disable swap and core dumps. Keep Docker's private PID namespaces and default seccomp profile. Do not mount Weft volumes, keys, sockets or networks.

## Install

As the Docker administrator, from the repository root, set a DNS name reachable from the Weft web and work containers. Bind to a dedicated private interface reachable only by them. The default loopback binding is suitable for local tests. A container's own loopback cannot reach the host.

```sh
export EXECUTOR_HOST=executor.example.org
export EXECUTOR_BIND=192.0.2.10
export EXECUTOR_ORIGIN=https://$EXECUTOR_HOST:8443
export EXECUTOR_DIR=/opt/weft-personal-ai
export COMPOSE_FILE=deploy/personal-ai/compose.yaml
install -d -m 700 "$EXECUTOR_DIR"
deploy/personal-ai/keys.sh
deploy/personal-ai/install.sh
docker compose build gateway
docker compose up -d --no-build
docker compose ps
```

Generate files as root with rootful Docker. Keep the installation directory outside the checkout. The installer downloads unmodified Linux binaries into a read-only mount. It checks every release against the digest in [install.sh](install.sh) before extracting a named file. No provider program enters the build or the repository. Keep the CA signing key offline. Transfer the following settings through your secret store to **both** Weft services, then recreate them.

- `WEFT_AI_EXECUTOR_URL` is the value of `EXECUTOR_ORIGIN` followed by `/v1`.
- `WEFT_AI_EXECUTOR_KEY` is the single line in `gateway/bearer`.
- `WEFT_AI_EXECUTOR_TLS` is the single line in `client/tls` (base64 of the CA, client certificate and client private key). Protect it as a secret.

Both Weft services need the same existing vault key. The executor must never receive it. Use the existing 0103 migration. Keep request bodies, response bodies, authorization headers and login paths out of traces, reverse proxies and logs. Weft redeems a single-use login URL over mTLS using the initiating person's current directory. The browser stays in Settings. For Claude and Gemini, open the provider link, copy the returned authorization code and select **Paste and verify** (or paste it into the field). For ChatGPT and Grok, one button copies the device code and opens the provider link, and Settings polls the status until the sign-in ends. For Grok, the gateway adds `confirm: true` beside the device code only when the program prints "Confirm this code in your browser:". Status reports `expired: true` for a stored profile that no longer signs in. Cancel in Settings even after refreshing the page. Weft must redeem the initial link within 28 seconds. After that, interactive sign-in can take up to 15 minutes from launch. Provider codes can expire earlier.

Set these optional positive integer variables before starting Compose. `LOGIN_SECONDS` sets the interactive deadline (default and maximum 900). `LOGIN_PER_COMPANY` defaults to 2 across providers. `LOGIN_TOTAL` defaults to 6 across all companies. Each provider has two dedicated sign-in containers with different UIDs and private tmpfs mounts. Each company can hold only one of the two sign-in slots per provider. When a limit is reached, Settings asks the person to try again. A root-only lease per active container contains the opaque directory and a company HMAC for sign-ins or a person HMAC for questions. The supervisors release the admission lock before running a program. Each active supervisor holds a separate lock on its lease until completion. If a container stops, the kernel releases that lock and the next admission or status check removes the orphaned lease. Restart any manually stopped sign-in container promptly to restore capacity. Docker does not automatically restart a manually stopped service. Deploy Weft and the executor together for the new connect field.

Set `QUESTION_SLOTS` to an integer from 1 through 32 before `docker compose up`. Compose starts that many question replicas per program (default 2). Each replica adds a 1 GiB memory ceiling, including its 512 MiB tmpfs. With four programs the combined ceiling is 13 GiB plus 4 GiB per slot level, or 21 GiB across 21 containers by default. Allow additional memory for the host and Docker. Drain questions before resizing and restart stopped replicas to restore capacity.

Each person can run one question across all programs. The executor returns `busy` immediately if that person has a question running or all slots for the requested program are occupied. Status, fixed tests and disconnect use the short supervisor. A per-account lock protects trusted credential refreshes and is released before question input. Disconnect revokes the directory and cancels that account’s active question. After submission, an invalid or rejected result is `unanswered`, with a `reason` from the same closed list as the check below when one is known. A deadline or loss of the response is `uncertain`. Neither outcome triggers another send. A question has its own deadline, `ASK_SECONDS`, between 28 and 95 seconds (default 90). Set it in the environment of both the runners and the gateway; Compose passes it to both. Weft waits up to 100 seconds for the reply and treats a later reply as `uncertain`. The comparison of the profile against the answer runs off the supervisor loop, so a disconnect or a deadline still reaches a running question. The real time a provider takes to answer through a real account is not measured yet.

## Isolation and checks

The gateway requires client certificates from its private CA and a bearer key. Weft verifies the server name and certificate against that CA. Only the gateway has an external network. Each program has a separate supervisor for status, probes and logout. Each supervisor has private PID and loopback-only network namespaces. A root-only Unix socket carries each provider's control traffic. A separate socket carries CONNECT requests to an exact allowlist on port 443. The gateway checks the TLS server name against the CONNECT host, resolves IPv4 once, rejects non-public answers and dials the checked address. There is no direct DNS or network fallback. See [protocol.py](protocol.py) for the list.

A supervisor starts one unprivileged process tree at a time. It alone can change identity, restore files and kill all remaining processes in its namespace. No Docker API is needed. The CLI has no capabilities, no privilege escalation, an empty work directory and a separate home in a 512 MiB tmpfs. Landlock limits reads, writes, execution and TCP connections. Landlock allows direct execution of the selected binary and the system ELF loader. The loader can also map readable ELF files under `/usr/lib`. Shells under `/usr/bin` are unreadable. The read-only system, one CPU, at most 32 tasks (64 for ChatGPT, 128 for Grok), 1024 MiB memory, 28-second deadline for short operations, a separate question deadline and combined 64 KiB output limit also apply to children. Linux counts individual threads in the PID limit. Claude and Antigravity get 32 tasks each. ChatGPT gets 64 and Grok gets 128, and both run under a seccomp filter that permits only threads within the single CLI process and rejects fork, vfork, non-thread clones and programs that exist only in memory (`memfd_create`, `execveat`). ChatGPT starts one worker for each processor of the host unless `TOKIO_WORKER_THREADS` is set, so the supervisor sets it to 2. A complete question with an invented sign-in then peaks at 29 tasks for ChatGPT and 52 for Grok, the same with 16, 32 and 64 processors. The supervisor also turns the usage events of both programs off. Failure to install the sandbox stops execution.

Only regular profile files survive, capped at 16 MiB per profile and encrypted with AES-256-GCM bound to provider and opaque directory. No token parsing. Work and temporary files are discarded. Disconnect interrupts running work, attempts the program's logout and erases local state even if the provider is offline. An empty revocation marker blocks late requests. Provider-side revocation during outages requires the account holder. A startup and hourly sweep removes inactive profiles after `RETENTION_DAYS` (default 30). Status saves refreshed credentials with the original activity time. The sweep removes revocation markers one day after the retention period.

CI runs a hostile stand-in and the pinned status commands with empty homes. Only Claude has the tools-off registry configuration and a fixed probe. Questions run through the same sandbox. No real account has been tested. Verify sign-in, device or paste-back UI, persistence after restart, status after access-token expiry followed by the Claude probe, expiry, provider revocation, logout and the Claude OK reply with an individual account before relying on them.

## Qualify a program

Use one executor per Weft installation. Deploy all supervisors, gateway and Weft together. The endpoint remains `/v1`. Older deployments retain account operations and the fixed Claude test. Without the new status capability Weft sends no questions. Roll back by restoring the previous images together. No new migration is needed.

Claude admits questions with an empty tool list and an explicit MCP denial. Review the [provider conditions](../../docs/site/content/docs/team/personal-ai.mdx#provider-conditions) before deployment. For **ChatGPT** and **Grok**, run this check once per installation and program. Allow about five minutes per program. Gemini stays disabled until a documented restriction on provider-side tools is available.

1. Prepare a dedicated HTTPS hostname you control. Confirm its request log is live with a separate test path. Open the provider activity view (see below). Use a private, unrecorded terminal with the Compose environment above.
2. Run `docker compose exec gateway python3 -B qualify.py OpenAI` or replace `OpenAI` with `Grok`. This clears any previous approval. Enter the hostname alone, for example `canary.example.org`. Spaces and capitals are ignored. The check asks again when the name is not valid. Follow the printed provider link and sign in with your own device code within ten minutes.
3. The check requests web search, retrieval and hosted code against a random path. It tells the program to reply FAIL if any remote or provider-side tool is available, for example apps, plugins, connectors, browser or image generation. Tools that run only inside the program on this computer do not count. It requires a matching challenge reply, a nonempty set of permitted CONNECT hosts and successful local disconnection of the temporary profile. Quotes, emphasis and one final period around the reply are accepted. It prints only the test address and destination names after sign-in. The CONNECT hosts are printed even when the check fails, with any refused hosts and the number of connections closed without a usable host name. A refused host is not always the reason for a failure. Check the provider activity and canary for at least 60 seconds. Type `CONFIRM` only if you can verify no tools ran, no canary request arrived and every host is required. Otherwise decline. A model reply alone cannot establish this.

When the check fails it ends with one sentence for one of these reasons. It never prints the answer, a token, a code or a profile path.

| Reason                        | Meaning                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Tool available                | The program replied FAIL: it says a remote or provider-side tool is available, such as web search, apps or image generation.         |
| Unexpected answer             | The reply is not the challenge code alone, or is longer than 64 bytes. Repeat the check once if the program only announced a tool.   |
| No host                       | The program answered without a CONNECT to a permitted question host.                                                                 |
| Host not allowed              | The program failed after the gateway refused the host that renews its sign-in, which questions may not use. Sign in again.           |
| Stopped early                 | The program ended with an error before it contacted a permitted provider host.                                                       |
| Thread limit                  | The kernel refused a thread because the container reached its task limit. See `pids_limit` in the Compose file.                      |
| Output limit                  | The program printed more than 64 KiB.                                                                                                |
| Turn limit                    | The program used its three turns without an answer. The model usually tried a tool that it does not have. Repeat the check.          |
| Usage limit                   | The program says that the account reached a usage or rate limit.                                                                     |
| Held by the disclosure filter | The reply matched a file of the program, or the reply is token-shaped.                                                               |
| Time limit                    | The question took longer than `ASK_SECONDS`.                                                                                         |
| Provider error                | The program contacted the provider and ended with another error, such as a refused plan or model. Check the account at the provider. |
| Executor                      | The executor gave no reason. Check that all its services run.                                                                        |
| Sign-in expired               | The sign-in did not finish, or ended before the question.                                                                            |

### Provider activity

The operator must still check provider activity. Reviewed 23 December 2026:

- **ChatGPT.** No official page lists the tools a Codex CLI session used. The [Codex usage help](https://help.openai.com/en/articles/20001478-reviewing-work-and-codex-usage-and-using-personal-analytics-in-chatgpt-desktop) shows usage with plugin calls and skill invocations in ChatGPT, and [Settings, Usage](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan) shows limits. Check there that no plugin or app activity appears for the check. [Active sessions](https://help.openai.com/en/articles/20001257-managing-active-sessions-in-chatgpt) does not show CLI sessions.
- **Grok.** No official account page lists tools. The [sessions documentation](https://docs.x.ai/build/features/sessions) records tool calls only in the local `~/.grok/sessions`, which the executor discards after every question.

Without such a page, rely on this evidence together: the `offline.py tools` check in CI, the printed CONNECT hosts and the canary log. Any usage or plugin activity in the provider account during the check means decline.

The CI check runs the pinned program with the registry arguments against a local fake provider. It fails if the program offers any tool outside a short local list, or if Grok warns that a disallowed name matches no tool. For ChatGPT the local list holds `exec`, `wait` and two messaging tools. `exec` runs JavaScript in an embedded V8 engine without network or file access, and it can call nested tools. The check compares the nested tools that `exec` declares, and the ones it lists when it really runs, with a fixed list of six local names. In the pinned version `exec` needs a separate `codex-code-mode-host` program that the installer does not install, so it fails closed. A second CI check asks the same question with an invented sign-in through the real supervisor, sandbox and limits, up to the request that carries the question. It also switches on the Grok account settings that add tools and usage events, lets the model try two tools that it was not offered, and forces the thread limit. Neither check shows tools that a provider adds on the server side for a real account. The registry arguments, the challenge and the canary cover those.

Grok gets three turns. No turn offers a tool, but a model can still try one. The program then answers that the tool does not exist, and that costs a turn. All turns share the deadline and the output limit of one question.

The pinned Grok always writes the question and the answer to its session folder in the home. The filter skips text that repeats the question. It also ignores whole copies of the answer, but only in session files that this question created. It still compares everything else with the answer, including older sessions, the sign-in files and any other text in the new session files, before and after the question. This relies on Grok never writing a new credential only as the exact whole answer in a new session file, because the filter skips such a copy.
4. Refresh Settings and use your own connected account. To withdraw approval run `docker compose exec gateway python3 -B qualify.py OpenAI disable` or use `Grok`. Watch for delayed canary hits and withdraw on any hit. Recheck after a provider change. Approval is bound to the local storage key, program digest, registry and observed hosts. It survives restart in the private bus volume.

Only question traffic uses this reduced host set. Status, sign-in and logout retain the registry firewall. CONNECT and TLS names cannot distinguish services sharing a permitted hostname. The check depends on human observation and cannot guarantee future provider behavior.

For every program the supervisor snapshots trusted status refreshes **before** sending a question. It discards the entire question-time home, including any token refresh during that command. Reconnect if needed. No question-time files are eligible for persistence. The executor rejects token-shaped strings and 16-byte matches against regular home files before or after execution, except text that repeats the question. It skips low-variety formatting runs containing no ASCII letters or digits. This may block ordinary answers and cannot detect every transformed secret. Neither this filter nor a read-only tool setting replaces isolation. CI uses simulated device sign-in, canary confirmation and hostile programs with real Linux boundaries. It makes no authenticated provider requests.

## Maintenance

- To upgrade, stop this project. Review provider release files, digests, destinations, login output, terms and registry arguments together. Repeat the Linux checks. Run the installer again, rebuild the gateway and recreate all services. Do not enable automatic updates.
- Before certificate expiry (365 days), stop web and work, stop the executor and move `gateway`, `client`, `ca.srl` and any old CA key to a protected location. Run `keys.sh` again, keeping `storage.key`. Replace both Weft configurations together. Recreate services, check status and destroy obsolete keys. To rotate storage encryption, drain and erase profiles first and generate a new 32-byte key. Everyone must reconnect.
- Back up deployment configuration and version pins only. Exclude the entire installation directory, Compose volumes, credentials, logs, tmpfs, environment secrets and snapshots of those resources. Restore as a clean installation with new keys and empty volumes. Reconnect individually. Stop work during Weft vault rotation and restart it with the same key as web to drain obsolete accounts.
- For removal, disconnect everyone, keep work running until the cleanup queue drains, then unset all three executor settings and recreate web and work. With this project's environment still set, run `docker compose down -v` and securely remove this installation directory and its signing material.

## Releases and terms reviewed 22 December 2026

- [Claude Code 2.1.354](https://downloads.claude.ai/claude-code-releases/2.1.354/manifest.json), proprietary. [Anthropic conditions](https://code.claude.com/docs/en/legal-and-compliance) cover unmodified hosting, commercial agreements and individual authentication.
- [Antigravity CLI 1.6.1](https://antigravity.google/cli/install.sh), proprietary. [Google terms](https://antigravity.google/terms) and [FAQ](https://antigravity.google/docs/faq/) address unmodified headless use, pooling and raw inference proxies.
- [Codex 0.179.0](https://www.npmjs.com/package/@openai/codex), [Apache-2.0](https://github.com/openai/codex/blob/main/LICENSE). [Authentication guidance](https://developers.openai.com/codex/auth/) distinguishes subscription login from automated API workflows.
- [Grok Build 1.0.116](https://x.ai/cli/install.sh), proprietary. See [terms](https://x.ai/legal/terms-of-service) and [plans](https://docs.grok.com/build/agents-window/help/account-and-billing/pricing). The public binary treats `whoami` as prompt text. Never use it to test an account. `models` exits zero even when signed out. The executor requires the explicit logged-in message. Verify its positive wording with a person.
