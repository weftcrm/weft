/* SPDX-License-Identifier: AGPL-3.0-only */
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <stdio.h>
#include <string.h>
#include <sys/mount.h>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    int result;
    if (strcmp(argv[1], "mount") == 0) {
        result = mount("tmpfs", "/tmp", "tmpfs", MS_NOEXEC | MS_NOSUID | MS_NODEV, "size=4096");
    } else if (strcmp(argv[1], "unshare") == 0) {
        result = unshare(CLONE_NEWNS);
    } else {
        return 2;
    }
    if (result != -1 || errno != EPERM) return 1;
    puts("EPERM");
    return 0;
}
