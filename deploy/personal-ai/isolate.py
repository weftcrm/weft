# SPDX-License-Identifier: AGPL-3.0-only
"""Unprivileged Linux launcher. Fail closed if Landlock ABI 4 is unavailable."""
import ctypes
import os
import struct
import sys

libc = ctypes.CDLL(None, use_errno=True)
CREATE, ADD, RESTRICT = 444, 445, 446
EXEC, WRITE, READ, LIST = 1, 2, 4, 8
CONNECT = 2


def checked(value):
    if value < 0:
        raise OSError(ctypes.get_errno(), "sandbox")
    return value


def confine(binary):
    if os.getuid() != 65534 or libc.prctl(39, 0, 0, 0, 0) != 1:  # PR_GET_NO_NEW_PRIVS
        raise RuntimeError("invalid identity")
    abi = checked(libc.syscall(CREATE, 0, 0, 1))
    if abi < 4:
        raise RuntimeError("Landlock ABI 4 required")
    files = (1 << 15) - 1
    rules = checked(libc.syscall(CREATE, struct.pack("QQ", files, CONNECT), 16, 0))

    def allow(path, access):
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        checked(libc.syscall(ADD, rules, 1, struct.pack("Qi", access, fd), 0))
        os.close(fd)

    allow(binary, READ | EXEC)
    # Landlock checks the ELF interpreter as well as the program. Keep all
    # other system executables (including shells) unreadable and unexecutable.
    loader = {"x86_64": "/lib64/ld-linux-x86-64.so.2",
              "aarch64": "/lib/ld-linux-aarch64.so.1"}[os.uname().machine]
    allow(loader, READ | EXEC)
    for path in ("/usr/lib", "/etc/ssl/certs", "/usr/share/ca-certificates"):
        allow(path, READ | LIST)
    for path in ("/etc/ld.so.cache", "/etc/hosts", "/etc/passwd", "/etc/nsswitch.conf",
                 "/dev/urandom", "/dev/random"):
        allow(path, READ)
    allow("/dev/null", READ | WRITE)
    # No execution, device nodes or hard links outside the private tmpfs.
    allow("/session", files & ~(EXEC | (1 << 6) | (1 << 11)))
    checked(libc.syscall(ADD, rules, 2, struct.pack("QQ", CONNECT, 8123), 0))
    checked(libc.syscall(RESTRICT, rules, 0))
    os.close(rules)


if __name__ == "__main__":
    try:
        confine(sys.argv[1])
        os.execv(sys.argv[1], sys.argv[1:])
    except Exception:
        sys.exit(125)
