# SPDX-License-Identifier: AGPL-3.0-only
"""Inspect the running deployment from CI. No Docker access inside the service."""
import json
import subprocess


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True)


ids = docker("compose", "ps", "-q").split()
assert len(ids) == 21
slots = []
uids = set()
for container in json.loads(docker("inspect", *ids)):
    config = container["Config"]
    service = config["Labels"]["com.docker.compose.service"]
    host = container["HostConfig"]
    assert host["ReadonlyRootfs"] and not host["Privileged"], service
    assert host["CapDrop"] == ["ALL"], service
    assert "no-new-privileges:true" in host["SecurityOpt"], service
    assert host["IpcMode"] == "none" and not host["PidMode"], service
    # The launcher filter keeps these two at one process whatever the limit.
    pids = {"openai": 64, "grok": 128}.get(service.split("-")[0], 32)
    assert host["PidsLimit"] == pids, service
    assert host["Memory"] == host["MemorySwap"] == 1024**3, service
    assert host["NanoCpus"] == 1_000_000_000, service
    mounts = container["Mounts"]
    assert all("docker.sock" not in str(m) for m in mounts), service
    destinations = {m["Destination"] for m in mounts}
    if service == "gateway":
        assert destinations == {"/bus", "/keys"} and not host["CapAdd"]
        continue
    assert host["NetworkMode"] == "none", service
    assert destinations == {"/bus", "/profiles", "/storage.key", "/programs"}, service
    assert all(not m["RW"] for m in mounts if m["Destination"] in ("/programs", "/storage.key"))
    assert {cap.removeprefix("CAP_") for cap in host["CapAdd"]} == {
        "CHOWN", "DAC_OVERRIDE", "KILL", "SETGID", "SETUID"}
    assert {"noexec", "nosuid", "nodev", "size=512m", "nr_inodes=8192"} <= set(
        host["Tmpfs"]["/session"].split(","))
    if service.endswith("-ask"):
        assert config["Cmd"][-1] == "ask"
        slots.append(service)
    if "-login-" in service:
        uids.add(int(config["Cmd"][-1]))
assert sorted(slots) == sorted(["claude-ask", "gemini-ask", "openai-ask", "grok-ask"] * 2)
assert uids == set(range(61001, 61009))
print("Compose runtime limits and mounts passed")
