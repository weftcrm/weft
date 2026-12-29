# SPDX-License-Identifier: AGPL-3.0-only
"""Build a private rehearsal with disposable keys. No upload or publication step."""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, rsa
from server import ROOT, fingerprint
from storage import Closed, digest, encode, require
from verify_release import (DOCKERFILE, HASH, LIFETIME, PREHASHED, PSS, REPOSITORY, SHA,
                            advance, checksums, number, parse, verify)


def git(*args):
    return subprocess.check_output(["git", "--no-replace-objects", *args], cwd=ROOT, text=True).strip()


def plan(releases):
    head = git("ls-remote", "--exit-code", REPOSITORY + ".git", "refs/heads/main").split()[0]
    history = git("rev-list", "--first-parent", "--reverse", head).splitlines()
    position, last = -1, ()
    for version, commit in releases:
        require(re.fullmatch(SHA, commit) and commit in history, "expected a full SHA on main")
        require(history.index(commit) > position and number(version) > last,
                "versions and commits must both advance")
        position, last = history.index(commit), number(version)


def build(bundle, version, commit):
    # The working tree, including any untracked files, never enters the context.
    with tempfile.TemporaryFile() as source:
        subprocess.run(["git", "--no-replace-objects", "archive", commit], cwd=ROOT, stdout=source, check=True)
        source.seek(0)
        subprocess.run(["docker", "buildx", "build", "--platform", "linux/amd64", "--file", DOCKERFILE,
                        "--build-arg", f"WEFT_VERSION={commit}", "--label", f"org.opencontainers.image.revision={commit}",
                        "--label", f"org.opencontainers.image.version={version}", "--metadata-file", "metadata.json",
                        "--output", "type=docker,dest=image.tar", "-"], cwd=bundle, stdin=source, check=True,
                       env={**os.environ, "BUILDX_METADATA_PROVENANCE": "min"})
    path = bundle / "metadata.json"
    metadata = json.loads(path.read_bytes())
    path.unlink()
    config = metadata["containerimage.config.digest"]
    require(re.fullmatch("sha256:" + HASH, config), "missing Docker image ID")
    return dict(config=config, buildkit=metadata["buildx.build.provenance"])


def sign_image(bundle, version, commit, metadata, notes, key):
    image = fingerprint(bundle / "image.tar")
    provenance = encode(dict(repository=REPOSITORY, commit=commit, version=version, image=image,
                             dockerfile=DOCKERFILE, platform="linux/amd64", build=metadata))
    sums = checksums(image, provenance, notes)
    (bundle / "provenance.json").write_bytes(provenance)
    (bundle / "NOTES.md").write_bytes(notes)
    (bundle / "SHA256SUMS").write_bytes(sums)
    (bundle / "SHA256SUMS.sig").write_bytes(key.sign(sums, PSS, hashes.SHA256()))
    (bundle / "image.tar.sig").write_bytes(key.sign(bytes.fromhex(image), PSS, PREHASHED))
    return dict(commit=commit, version=version, image=image, checksums=digest(sums))


def issue(bundle, key, previous, entry=None):
    """Append one release, or refresh just the index, including after a key rotation."""
    now = int(time.time())
    history = previous["releases"] if previous else []
    raw = encode(dict(format="weft-index-v1", serial=previous["serial"] + 1 if previous else 1,
                      issued=now, expires=now + LIFETIME, releases=history + ([entry] if entry else [])))
    index = parse(raw)
    if previous:
        advance(previous, index)
    (bundle / "index.json").write_bytes(raw)
    (bundle / "index.json.sig").write_bytes(key.sign(raw))
    return index


def rehearse(out, releases):
    require("GITHUB_ACTIONS" not in os.environ, "run the rehearsal locally")
    plan(releases)
    out.mkdir(mode=0o700)
    trust = out / "trust"
    trust.mkdir(mode=0o700)
    image = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    index = ed25519.Ed25519PrivateKey.generate()
    for name, key in (("image", image), ("index", index)):
        (trust / f"{name}.pub").write_bytes(key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))

    previous = None
    for version, commit in releases:
        bundle = out / version
        bundle.mkdir()
        metadata = build(bundle, version, commit)
        start = previous["releases"][-1]["commit"] + ".." if previous else ""
        changes = git("log", "--first-parent", "--format=- %s", start + commit)
        notes = (f"# Weft {version}\n\nLocal rehearsal for Linux amd64. "
                 f"[Source]({REPOSITORY}/commit/{commit})\n\n## Changes\n\n{changes}\n").encode()
        entry = sign_image(bundle, version, commit, metadata, notes, image)
        previous = issue(bundle, index, previous, entry)
        # In a rehearsal the builder itself is the independent source of the initial checkpoint.
        if not start:
            (trust / "checkpoint.json").write_bytes(encode(previous))
        verify(trust, bundle, commit)
        print("Verified local rehearsal", version, commit, entry["image"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path, help="new directory outside the checkout")
    parser.add_argument("--release", action="append", required=True, nargs=2, metavar=("VERSION", "SHA"))
    args = parser.parse_args()
    try:
        require(not args.out.resolve().is_relative_to(ROOT), "keep rehearsal output outside the checkout")
        rehearse(args.out, args.release)
    except (Closed, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"Weft refused the rehearsal: {error}")
