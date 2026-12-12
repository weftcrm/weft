/* SPDX-License-Identifier: AGPL-3.0-only */
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/ptrace.h>
#include <sys/wait.h>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    int result;
    if (strcmp(argv[1], "mount") == 0) {
        result = mount("tmpfs", "/tmp", "tmpfs", MS_NOEXEC | MS_NOSUID | MS_NODEV, "size=4096");
        if (result == 0 && umount("/tmp") != 0) return 2;
    } else if (strcmp(argv[1], "unshare") == 0) {
        result = unshare(CLONE_NEWNS);
    } else if (strcmp(argv[1], "ptrace") == 0) {
        /* PID 1 is the fixture container's own init in both runs. */
        result = (int)ptrace(PTRACE_ATTACH, 1, NULL, NULL);
        if (result == 0) {
            int status;
            if (waitpid(1, &status, __WALL) != 1 || !WIFSTOPPED(status) ||
                ptrace(PTRACE_DETACH, 1, NULL, NULL) != 0) return 2;
        }
    } else {
        return 2;
    }
    if (result == 0) {
        puts("allowed");
        return 0;
    }
    if (errno == EPERM) {
        puts("EPERM");
        return 0;
    }
    return 1;
}
