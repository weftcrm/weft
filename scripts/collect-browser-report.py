# SPDX-License-Identifier: AGPL-3.0-only
"""Copies the public browser report out of the sandbox, for the artefact.

scripts/public-browser-sandbox.sh runs it as root once every process of the
sandbox has ended. The sources are folders the sandbox's users could write;
the destination is a new folder this script creates under a folder of the
runner. Nothing in either path is followed through a link: every folder is
opened from / one component at a time with O_NOFOLLOW, and every file and
folder below a source is opened relative to the descriptor of its parent.

- The report (--report): folders and regular files with one link only, with
  names of plain characters and an extension of REPORT_EXTENSIONS, at most
  --max-files files and folders and --max-bytes bytes in all, --max-file-bytes
  each, and folders at most MAX_DEPTH deep. A folder is listed no further than
  the entries left, and a write that stops short fails the copy. Anything else
  fails the copy.
- The logs (--logs): at most MAX_LOGS regular files named like `build.log`, one link only, of
  which only the last --log-bytes bytes are kept, in logs/ of the destination.

Every file is written new (O_EXCL), owned by --uid/--gid, mode 0644 (folders
0755). On any error the destination is removed whole and the script exits 1:
a partial copy is never left behind. Messages name a path only in an escaped
form, so text of the sandbox never reaches the log as is.

Usage:
  python3 -I scripts/collect-browser-report.py --dest DIR --uid N --gid N
      [--report DIR] [--logs DIR] [--require NAME]... [--max-files N]
      [--max-bytes N] [--max-file-bytes N] [--log-bytes N]
"""

import argparse
import os
import re
import shutil
import stat
import sys

REPORT_EXTENSIONS = {
    ".css",
    ".html",
    ".ico",
    ".jpeg",
    ".jpg",
    ".js",
    ".json",
    ".md",
    ".png",
    ".svg",
    ".ttf",
    ".txt",
    ".webm",
    ".webmanifest",
    ".woff",
    ".woff2",
    ".zip",
}
NAME = re.compile(r"^[A-Za-z0-9_.+=@,-][A-Za-z0-9 _.+=@,-]{0,199}$")
LOG_NAME = re.compile(r"^[a-z][a-z0-9-]{0,40}\.log$")
MAX_DEPTH = 12
# The sandbox writes a handful of logs; more is not its doing.
MAX_LOGS = 16
CHUNK = 1 << 16
FOLDER = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC


class Refused(Exception):
    """The copy is refused; the message names no text of the sandbox as is."""


def shown(path):
    """A path as the log may show it: escaped, never a raw name."""
    return ascii(path)


def open_folder(path):
    """A descriptor of the folder `path`, with no link at any component."""
    if not os.path.isabs(path):
        raise Refused(f"{shown(path)} is not an absolute path")
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for part in path.split("/"):
            if part in ("", "."):
                continue
            if part == "..":
                raise Refused(f"{shown(path)} has a .. component")
            try:
                child = os.open(part, FOLDER, dir_fd=fd)
            except OSError as error:
                raise Refused(
                    f"{shown(path)}: a component is a link, not a folder, or missing ({error.strerror})"
                ) from None
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


class Budget:
    def __init__(self, files, total, per_file):
        self.files = files
        self.total = total
        self.per_file = per_file
        self.used_files = 0
        self.used_entries = 0
        self.used_bytes = 0

    def entry(self, where, is_file):
        """Counts a file or a folder against the limit on entries."""
        self.used_entries += 1
        if is_file:
            self.used_files += 1
        if self.used_entries > self.files:
            raise Refused(f"more than {self.files} files and folders, at {shown(where)}")

    def take(self, count, where, written):
        if written > self.per_file:
            raise Refused(f"{shown(where)} is larger than {self.per_file} bytes")
        self.used_bytes += count
        if self.used_bytes > self.total:
            raise Refused(f"more than {self.total} bytes in all, at {shown(where)}")


def open_file(parent, name, where):
    """A descriptor of the regular file `name` in `parent`: not a link, one link only."""
    try:
        fd = os.open(
            name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=parent
        )
    except OSError as error:
        raise Refused(f"{shown(where)} cannot be opened ({error.strerror})") from None
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        os.close(fd)
        raise Refused(f"{shown(where)} is not a regular file")
    if info.st_nlink != 1:
        os.close(fd)
        raise Refused(f"{shown(where)} has more than one link")
    return fd, info


def write_all(out, data, where):
    """Writes all of `data`; a write that stops short refuses the copy."""
    view = memoryview(data)
    while view:
        count = os.write(out, view)
        if count <= 0:
            raise Refused(f"{shown(where)} could not be written whole")
        view = view[count:]


def names_in(source, where, budget):
    """The names in the folder `source`, read no further than the entries left in the budget."""
    names = []
    left = budget.files - budget.used_entries
    with os.scandir(source) as entries:
        for entry in entries:
            names.append(entry.name)
            if len(names) > left:
                raise Refused(f"more than {budget.files} files and folders, at {shown(where or '.')}")
    return sorted(names)


def create(parent, name, uid, gid):
    fd = os.open(
        name,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o644,
        dir_fd=parent,
    )
    os.fchown(fd, uid, gid)
    os.fchmod(fd, 0o644)
    return fd


def make_folder(parent, name, uid, gid):
    os.mkdir(name, 0o755, dir_fd=parent)
    fd = os.open(name, FOLDER, dir_fd=parent)
    os.fchown(fd, uid, gid)
    os.fchmod(fd, 0o755)
    return fd


def copy_file(source, name, target, here, budget, uid, gid):
    fd, _ = open_file(source, name, here)
    try:
        out = create(target, name, uid, gid)
        try:
            written = 0
            while True:
                data = os.read(fd, CHUNK)
                if not data:
                    break
                written += len(data)
                budget.take(len(data), here, written)
                write_all(out, data, here)
        finally:
            os.close(out)
    finally:
        os.close(fd)


def copy_tree(source, target, where, depth, budget, uid, gid):
    if depth > MAX_DEPTH:
        raise Refused(f"{shown(where)} is more than {MAX_DEPTH} folders deep")
    for name in names_in(source, where, budget):
        here = f"{where}/{name}" if where else name
        if not NAME.match(name) or name in (".", ".."):
            raise Refused(f"{shown(here)} has a name of characters the report does not use")
        info = os.stat(name, dir_fd=source, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            budget.entry(here, False)
            try:
                child = os.open(name, FOLDER, dir_fd=source)
            except OSError as error:
                raise Refused(f"{shown(here)} cannot be opened ({error.strerror})") from None
            try:
                made = make_folder(target, name, uid, gid)
                try:
                    copy_tree(child, made, here, depth + 1, budget, uid, gid)
                finally:
                    os.close(made)
            finally:
                os.close(child)
        elif stat.S_ISREG(info.st_mode):
            if os.path.splitext(name)[1].lower() not in REPORT_EXTENSIONS:
                raise Refused(f"{shown(here)} is not a kind of file the report holds")
            budget.entry(here, True)
            copy_file(source, name, target, here, budget, uid, gid)
        else:
            raise Refused(f"{shown(here)} is not a folder or a regular file")


def copy_logs(source, target, keep, uid, gid):
    names = []
    with os.scandir(source) as entries:
        for entry in entries:
            names.append(entry.name)
            if len(names) > MAX_LOGS:
                raise Refused(f"logs holds more than {MAX_LOGS} entries")
    for name in sorted(names):
        if not LOG_NAME.match(name):
            raise Refused(f"logs/{shown(name)} is not a log the sandbox writes")
        fd, info = open_file(source, name, f"logs/{name}")
        try:
            start = max(0, info.st_size - keep)
            os.lseek(fd, start, os.SEEK_SET)
            out = create(target, name, uid, gid)
            try:
                if start:
                    write_all(out, f"[the first {start} bytes are not kept]\n".encode(), f"logs/{name}")
                left = keep
                while left > 0:
                    data = os.read(fd, min(CHUNK, left))
                    if not data:
                        break
                    left -= len(data)
                    write_all(out, data, f"logs/{name}")
            finally:
                os.close(out)
        finally:
            os.close(fd)


def collect(args, parent, name):
    """Fills the new folder `name` of `parent`; raises Refused or OSError."""
    made = os.open(name, FOLDER, dir_fd=parent)
    try:
        os.fchown(made, args.uid, args.gid)
        budget = Budget(args.max_files, args.max_bytes, args.max_file_bytes)
        if args.report:
            source = open_folder(args.report)
            try:
                copy_tree(source, made, "", 0, budget, args.uid, args.gid)
            finally:
                os.close(source)
        for required in args.require:
            try:
                info = os.stat(required, dir_fd=made, follow_symlinks=False)
            except FileNotFoundError:
                raise Refused(f"the report has no {shown(required)}") from None
            if not stat.S_ISREG(info.st_mode):
                raise Refused(f"{shown(required)} of the report is not a regular file")
        if args.logs:
            source = open_folder(args.logs)
            try:
                logs = make_folder(made, "logs", args.uid, args.gid)
                try:
                    copy_logs(source, logs, args.log_bytes, args.uid, args.gid)
                finally:
                    os.close(logs)
            finally:
                os.close(source)
        os.fchmod(made, 0o755)
        return budget
    finally:
        os.close(made)


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--dest", required=True)
    parser.add_argument("--uid", type=int, required=True)
    parser.add_argument("--gid", type=int, required=True)
    parser.add_argument("--report")
    parser.add_argument("--logs")
    parser.add_argument("--require", action="append", default=[])
    parser.add_argument("--max-files", type=int, default=2000)
    parser.add_argument("--max-bytes", type=int, default=200 * 1024 * 1024)
    parser.add_argument("--max-file-bytes", type=int, default=64 * 1024 * 1024)
    parser.add_argument("--log-bytes", type=int, default=256 * 1024)
    args = parser.parse_args(argv)

    dest = os.path.normpath(args.dest)
    parent_path, name = os.path.split(dest)
    if not name or not NAME.match(name) or name in (".", ".."):
        print(f"collect-browser-report: {shown(dest)} is not a folder to create", file=sys.stderr)
        return 1
    try:
        parent = open_folder(parent_path)
    except Refused as error:
        print(f"collect-browser-report: refused: {error}; nothing is kept", file=sys.stderr)
        return 1
    try:
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
        except OSError as error:
            print(
                f"collect-browser-report: {shown(dest)} cannot be created ({error.strerror})",
                file=sys.stderr,
            )
            return 1
        try:
            budget = collect(args, parent, name)
        except (Refused, OSError) as error:
            message = str(error) if isinstance(error, Refused) else f"{type(error).__name__} ({error.strerror})"
            print(f"collect-browser-report: refused: {message}; nothing is kept", file=sys.stderr)
            # The folder was made above through `parent`, so its path names it.
            shutil.rmtree(dest)
            return 1
        print(
            f"collect-browser-report: copied {budget.used_files} file(s), {budget.used_bytes} byte(s) of report"
        )
        return 0
    finally:
        os.close(parent)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
