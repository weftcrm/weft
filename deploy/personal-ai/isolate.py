# SPDX-License-Identifier: AGPL-3.0-only
"""Unprivileged Linux launcher. Fail closed if Landlock ABI 4 is unavailable."""
import ctypes
import errno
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


def threads_only():
    """Grok and Codex need many threads but may never spawn another process."""
    sec = ctypes.CDLL("libseccomp.so.2")
    sec.seccomp_init.restype = ctypes.c_void_p
    context = ctypes.c_void_p(sec.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
    if not context:
        raise RuntimeError("seccomp unavailable")

    def deny(name, error, condition=None):
        number = sec.seccomp_syscall_resolve_name(name)
        if number < 0:
            raise RuntimeError("unrecognized syscall")
        checked(sec.seccomp_rule_add_array(context, 0x50000 | error, number,
                                           int(condition is not None), condition))

    # clone3 hides flags behind a pointer. Force the libc fallback to clone.
    deny(b"clone3", errno.ENOSYS)
    if os.uname().machine == "x86_64":
        deny(b"fork", errno.EPERM)
        deny(b"vfork", errno.EPERM)
    # Landlock does not cover a program that exists only in memory. The
    # launcher itself starts the CLI with plain execve.
    deny(b"memfd_create", errno.EPERM)
    deny(b"execveat", errno.EPERM)
    # struct scmp_arg_cmp: argument 0, SCMP_CMP_MASKED_EQ, CLONE_THREAD, zero.
    deny(b"clone", errno.EPERM, struct.pack("IIQQ", 0, 7, 0x10000, 0))
    checked(sec.seccomp_load(context))
    sec.seccomp_release(context)


def confine(binary):
    allowed = (65534, *range(61001, 61009), *range(62001, 62033))
    if os.getuid() not in allowed or libc.prctl(39, 0, 0, 0, 0) != 1:  # PR_GET_NO_NEW_PRIVS
        raise RuntimeError("invalid identity")
    if binary in ("/programs/grok", "/programs/codex"):
        threads_only()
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
    # Landlock checks the ELF interpreter as well as the program. Shells under
    # /usr/bin are unreadable. The loader can still map readable ELF files.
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
