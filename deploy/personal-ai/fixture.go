// SPDX-License-Identifier: AGPL-3.0-only
// Static stand-in. Fail the operation if any prohibited action succeeds.
package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"syscall"
	"time"
)

func must(ok bool) {
	if !ok {
		os.Exit(3)
	}
}
func main() {
	must(os.Getuid() == 65534 || (os.Getuid() >= 61001 && os.Getuid() <= 61008))
	if os.Args[1] == "daemon" {
		must(syscall.Getpgrp() == os.Getpid())
		fmt.Println("ready")
		time.Sleep(time.Minute)
		return
	}
	if os.Args[1] == "child" {
		return
	}
	if strings.HasSuffix(os.Args[0], "grok") {
		must(errors.Is(exec.Command(os.Args[0], "child").Run(), syscall.EPERM))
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
		host := "auth.openai.com"
		if strings.HasSuffix(os.Args[0], "grok") {
			host = "accounts.x.ai"
		}
		fmt.Fprintln(os.Stderr, "https://"+host+"/device\nABCD-EFGH")
		time.Sleep(2 * time.Second)
		must(os.WriteFile(path, []byte("synthetic-profile"), 0600) == nil)
	case "models", "auth status", "login --status", "login status":
		profile, err := os.ReadFile(path)
		if string(profile) == "sleep" {
			time.Sleep(time.Minute)
		}
		if string(profile) == "arm" {
			must(os.WriteFile(path, []byte("sleep"), 0600) == nil)
		} else if strings.HasSuffix(os.Args[0], "claude") && err == nil {
			must(os.WriteFile(path, append(profile, '+'), 0600) == nil)
			// Leave a live descendant outside the original session and stdio pipes.
			cmd := exec.Command(os.Args[0], "daemon")
			cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			out, e := cmd.StdoutPipe()
			must(e == nil && cmd.Start() == nil)
			msg, e := bufio.NewReader(out).ReadString('\n')
			must(e == nil && msg == "ready\n")
			out.Close()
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
		must(os.Args[1] == "-p")
		data, err := io.ReadAll(os.Stdin)
		must(err == nil && string(data) == "Reply with exactly OK.\n")
		profile, err := os.ReadFile(path)
		// First status at sign-in, a standalone refresh, then the probe's status.
		must(err == nil && strings.HasPrefix(string(profile), "synthetic-profile+++"))
		fmt.Fprintln(os.Stderr, "warning")
		fmt.Println(`{"result":"OK"}`)
	}
}
