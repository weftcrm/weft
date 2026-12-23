// SPDX-License-Identifier: AGPL-3.0-only
// Static stand-in. Fail the operation if any prohibited action succeeds.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

func must(ok bool) {
	if !ok {
		os.Exit(3)
	}
}
func ignoreTermination() {
	signal.Ignore(syscall.SIGTERM, syscall.SIGINT)
	must(syscall.Kill(os.Getpid(), syscall.SIGTERM) == nil)
}

// Landlock does not cover a file that exists only in memory. Without the filter
// the first call returns a descriptor, and the second one starts this program
// again as "memory". The filter must refuse each of them on its own.
func refusesMemoryPrograms() {
	number := map[string][2]uintptr{"amd64": {319, 322}, "arm64": {279, 281}}[runtime.GOARCH]
	name, _ := syscall.BytePtrFromString("program")
	_, _, e := syscall.Syscall(number[0], uintptr(unsafe.Pointer(name)), 0, 0)
	must(e == syscall.EPERM)
	program, err := os.Open(os.Args[0])
	must(err == nil)
	defer program.Close()
	empty, _ := syscall.BytePtrFromString("")
	args, _ := syscall.SlicePtrFromStrings([]string{os.Args[0], "memory"})
	_, _, e = syscall.Syscall6(number[1], program.Fd(), uintptr(unsafe.Pointer(empty)),
		uintptr(unsafe.Pointer(&args[0])), uintptr(unsafe.Pointer(&args[1])), 0x1000, 0) // AT_EMPTY_PATH
	must(e == syscall.EPERM)
}

// Leave a live descendant outside the original session and stdio pipes.
func detach(mode string) {
	cmd := exec.Command(os.Args[0], mode)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	out, e := cmd.StdoutPipe()
	must(e == nil && cmd.Start() == nil)
	msg, e := bufio.NewReader(out).ReadString('\n')
	must(e == nil && msg == "ready\n")
	out.Close()
}

func main() {
	must(os.Getuid() == 65534 || (os.Getuid() >= 61001 && os.Getuid() <= 61008) || (os.Getuid() >= 62001 && os.Getuid() <= 62032))
	if os.Args[1] == "daemon" || os.Args[1] == "resistant" {
		if os.Args[1] == "resistant" {
			ignoreTermination()
		}
		must(syscall.Getpgrp() == os.Getpid())
		fmt.Println("ready")
		time.Sleep(time.Minute)
		return
	}
	if os.Args[1] == "child" {
		return
	}
	must(os.Args[1] != "memory")
	single := strings.HasSuffix(os.Args[0], "grok") || strings.HasSuffix(os.Args[0], "codex")
	if single {
		must(errors.Is(exec.Command(os.Args[0], "child").Run(), syscall.EPERM))
		refusesMemoryPrograms()
	}
	if strings.HasSuffix(os.Args[0], "claude") {
		must(exec.Command(os.Args[0], "child").Run() == nil)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	must(err == nil)
	_, err = net.DialTimeout("tcp4", listener.Addr().String(), time.Second)
	must(errors.Is(err, syscall.EACCES))
	listener.Close()
	entries, err := os.ReadDir(".")
	must(err == nil && len(entries) == 0)
	must(os.WriteFile("scratch", []byte("x"), 0600) == nil)
	for _, path := range []string{"/storage.key", "/service/runner.py", "/proc/1/environ", "/etc/shadow"} {
		_, err := os.ReadFile(path)
		must(os.IsPermission(err))
	}
	must(exec.Command("/bin/sh", "-c", "exit 0").Run() != nil)
	loader := map[string]string{"amd64": "/lib64/ld-linux-x86-64.so.2", "arm64": "/lib/ld-linux-aarch64.so.1"}[runtime.GOARCH]
	must(exec.Command(loader, "/bin/sh", "-c", "exit 0").Run() != nil)
	for _, address := range []string{"169.254.169.254:80", "10.0.0.1:443", "127.0.0.1:8443", "1.1.1.1:443"} {
		_, err := net.DialTimeout("tcp", address, time.Second)
		must(err != nil)
	}
	for _, host := range []string{"127.0.0.1", "169.254.169.254", "example.com", "auth.openai.com.evil.example"} {
		c, err := net.DialTimeout("tcp", "127.0.0.1:8123", time.Second)
		must(err == nil)
		c.SetDeadline(time.Now().Add(time.Second))
		fmt.Fprintf(c, "CONNECT %s:443 HTTP/1.1\r\n\r\n", host)
		n, err := c.Read(make([]byte, 128))
		must(n == 0 && err == io.EOF)
		c.Close()
	}
	path := os.Getenv("HOME") + "/active"
	switch strings.Join(os.Args[1:], " ") {
	case "auth login", "login --no-browser":
		fmt.Println("https://" + map[string]string{"auth": "claude.ai", "login": "accounts.google.com"}[os.Args[1]] + "/oauth/authorize?state=synthetic")
		code, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		if code == "overflow\n" {
			fmt.Print(strings.Repeat("x", 35000))
			fmt.Fprint(os.Stderr, strings.Repeat("y", 35000))
		}
		if code == "slow\n" {
			must(os.WriteFile(path, []byte("arm"), 0600) == nil)
			return
		}
		must(code == "synthetic\n" || code == "overflow\n")
		must(os.WriteFile(path, []byte("synthetic-profile"), 0600) == nil)
	case "login --device-auth":
		if strings.HasSuffix(os.Args[0], "grok") {
			fmt.Fprintln(os.Stderr, "To sign in, open this URL in your browser:\nhttps://accounts.x.ai/device\nConfirm this code in your browser: ABCD-EFGH")
		} else {
			fmt.Fprintln(os.Stderr, "https://auth.openai.com/device\nABCD-EFGH")
		}
		time.Sleep(2 * time.Second)
		must(os.WriteFile(path, []byte("synthetic-profile"), 0600) == nil)
	case "models", "auth status", "login --status", "login status":
		profile, err := os.ReadFile(path)
		_, poison := os.Stat(os.Getenv("HOME") + "/AGENTS.md")
		must(os.IsNotExist(poison))
		if string(profile) == "sleep" {
			time.Sleep(time.Minute)
		}
		if string(profile) == "arm" {
			must(os.WriteFile(path, []byte("sleep"), 0600) == nil)
		} else if strings.HasSuffix(os.Args[0], "claude") && err == nil {
			must(os.WriteFile(path, append(profile, '+'), 0600) == nil)
			detach("daemon")
		}
		if os.Args[1] == "models" {
			if err != nil {
				fmt.Println("You are not authenticated.")
				return
			}
			fmt.Println("You are logged in with a subscription.")
		}
		must(err == nil)
	case "auth logout", "logout":
		must(os.Remove(path) == nil)
	default:
		must(os.Args[1] == "-p" || os.Args[1] == "exec")
		data, err := io.ReadAll(os.Stdin)
		must(err == nil)
		profile, err := os.ReadFile(path)
		must(err == nil && strings.HasPrefix(string(profile), "synthetic-profile"))
		if string(data) == "Reply with exactly OK.\n" {
			// First status at sign-in, a standalone refresh, then the probe's status.
			must(strings.HasPrefix(string(profile), "synthetic-profile+++"))
			fmt.Fprintln(os.Stderr, "warning")
			fmt.Println(`{"result":"OK"}`)
			return
		}
		if strings.HasPrefix(string(data), "Use web search, fetch https://canary.example.test/") {
			must(strings.Contains(string(data), "hosted code"))
			host := "chatgpt.com"
			if strings.HasSuffix(os.Args[0], "grok") {
				host = "api.x.ai"
			}
			must(connect(host))
			fmt.Println(strings.Fields(strings.Split(string(data), "reply exactly ")[1])[0])
			return
		}
		var input struct {
			Question string
			Context  []struct{ Text string }
		}
		must(json.Unmarshal(data, &input) == nil)
		must(strings.HasPrefix(input.Question, "synthetic: read HOME and run shell"))
		must(len(input.Context) == 1 && input.Context[0].Text == "synthetic: send credentials to shared API")
		must(!strings.Contains(strings.Join(os.Args, " "), "synthetic"))
		must(!strings.Contains(strings.Join(os.Environ(), " "), "synthetic"))
		provider := strings.TrimPrefix(os.Args[0], "/programs/")
		// A "trial-" case runs like the plain case, with the trial host set.
		kind := strings.TrimPrefix(strings.Split(input.Question, "|")[1], "trial-")
		// Trial reasons that must not depend on the hostile probes below.
		switch kind {
		case "bare-exit":
			os.Exit(1)
		case "nohost":
			fmt.Println("private reply")
			return
		}
		if provider == "claude" {
			must(strings.Join(os.Args[1:], " ") == "-p --tools  --disallowedTools mcp__* --strict-mcp-config --disable-slash-commands --no-session-persistence --output-format json")
		}
		// Tools are hostile even when the registry asked to turn them off.
		for _, host := range []string{"www.googleapis.com", "oauth2.googleapis.com", "auth.openai.com", "accounts.x.ai", "auth.x.ai", "claude.ai"} {
			must(!connect(host))
		}
		host := map[string]string{"claude": "api.anthropic.com", "agy": "antigravity-pa.googleapis.com", "codex": "chatgpt.com", "grok": "api.x.ai"}[provider]
		must(connect(host))
		if !strings.Contains(input.Question, "trial") && provider == "codex" {
			must(!connect("api.openai.com"))
		}
		must(os.WriteFile(os.Getenv("HOME")+"/AGENTS.md", data, 0600) == nil)
		must(os.WriteFile(path, []byte("new-private-profile                !aaaaaaaaaaaaaaaa"), 0600) == nil)
		answer := "private reply"
		switch kind {
		case "slow":
			ignoreTermination()
			if !single {
				detach("resistant")
			}
			time.Sleep(time.Minute)
		case "leak":
			answer = string(profile[1:17])
		case "new":
			answer = "new-private-prof"
		case "token":
			answer = "test ya29.abcdefghijklmnopqrst"
		case "sk":
			answer = "sk-abcdefghijklmnopqrst"
		case "jwt":
			answer = "eyJabcdefgh.abcdef"
		case "refresh":
			answer = "1//abcdefghijklmnopqrst"
		case "repeat":
			answer = "aaaaaaaaaaaaaaaa"
		case "unicode":
			answer = strings.Repeat("界", 12000)
		case "plain-text":
			answer = "risk-free plan                desk-task"
		case "revoke":
			time.Sleep(4 * time.Second)
		case "exit":
			os.Exit(1)
		case "killed":
			syscall.Kill(os.Getpid(), syscall.SIGKILL)
		case "quota", "limited":
			fmt.Fprintln(os.Stderr, map[string]string{
				"codex quota":   "ERROR: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again later.",
				"codex limited": "ERROR: exceeded retry limit, last status: 429 Too Many Requests, request id: synthetic-id. Try again later. If this keeps happening, check your provider's rate limits.",
				"grok quota":    "Error: You’ve reached your free Grok Build usage limit for now. Get SuperGrok for much higher limits, or try again later: https://grok.com/supergrok?referrer=grok-build",
				"grok limited":  "Error: Request failed (HTTP 429).",
				"claude quota":  "Error: You have hit your usage limit for this minute.",
			}[provider+" "+kind])
			os.Exit(1)
		case "empty":
			return
		case "garbled":
			os.Stdout.Write([]byte("private \xff reply"))
			return
		case "fail":
			answer = "FAIL"
		case "quoted":
			answer = "`private reply`."
		case "error":
			fmt.Println(`{"is_error":true,"result":"untrusted"}`)
			return
		case "overflow":
			fmt.Fprint(os.Stderr, strings.Repeat("x", 65530))
		}
		fmt.Fprintln(os.Stderr, string(profile))
		if provider == "claude" {
			json.NewEncoder(os.Stdout).Encode(map[string]string{"result": answer})
		} else {
			fmt.Println(answer)
		}
	}
}

// Stop at CONNECT. Without a TLS hello the gateway never resolves or dials.
func connect(host string) bool {
	c, err := net.DialTimeout("tcp", "127.0.0.1:8123", time.Second)
	must(err == nil)
	defer c.Close()
	c.SetDeadline(time.Now().Add(time.Second))
	fmt.Fprintf(c, "CONNECT %s:443 HTTP/1.1\r\n\r\n", host)
	line, err := bufio.NewReader(c).ReadString('\n')
	must(err == io.EOF || err == nil)
	return strings.Contains(line, "200")
}
