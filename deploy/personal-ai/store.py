# SPDX-License-Identifier: AGPL-3.0-only
"""Persist opaque regular files only, after the entire process tree has exited."""
import base64
import json
import os
import shutil
import stat
import time
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

HOME = Path("/session/home")
WORK = Path("/session/work")
TEMP = Path("/session/tmp")
MAX_PROFILE = 16 * 1024**2


def clear(*paths):
    for path in paths:
        if path.exists():
            shutil.rmtree(path)


def prepare(*paths):
    clear(*paths)
    for path in paths:
        path.mkdir(mode=0o700)
        os.chown(path, 65534, 65534)


class Store:
    def __init__(self, provider):
        self.root = Path("/profiles", provider)
        self.root.mkdir(mode=0o700, exist_ok=True)
        self.cipher = AESGCM(Path("/storage.key").read_bytes())
        self.lifetime = int(os.environ["RETENTION_DAYS"]) * 86400
        if self.lifetime <= 0:
            raise ValueError("invalid retention")
        self.staging = self.root / ".pending"
        self.staging.unlink(missing_ok=True)

    def expire(self, path):
        if path.is_file() and time.time() - path.stat().st_mtime >= self.lifetime:
            path.unlink()

    def purge(self):
        for path in self.root.glob("?" * 64):
            self.expire(path)

    def save(self, path, generation):
        files = {}
        total = 0
        for parent, _, names in HOME.walk():
            for name in names:
                file = parent / name
                info = file.lstat()
                if not stat.S_ISREG(info.st_mode):
                    continue
                total += info.st_size
                if total > MAX_PROFILE:
                    raise ValueError("profile too large")
                files[str(file.relative_to(HOME))] = base64.b64encode(file.read_bytes()).decode()
        nonce = os.urandom(12)
        plain = json.dumps([generation, files]).encode()
        self.staging.write_bytes(nonce + self.cipher.encrypt(nonce, plain, bytes(path)))
        self.staging.replace(path)

    def load(self, path):
        data = path.read_bytes()
        generation, files = json.loads(self.cipher.decrypt(data[:12], data[12:], bytes(path)))
        for name, encoded in files.items():
            if Path(name).is_absolute() or ".." in Path(name).parts:
                raise ValueError("invalid profile")
            file = HOME / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(base64.b64decode(encoded))
        for file in HOME.rglob("*"):
            os.chown(file, 65534, 65534)
        return generation
