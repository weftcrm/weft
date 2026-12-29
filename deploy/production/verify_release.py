# SPDX-License-Identifier: AGPL-3.0-only
"""Offline check of a Weft release. Only the operator's trust directory is writable."""
import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ed25519, padding, rsa, utils
from server import ROOT, fingerprint
from storage import Closed, digest, encode, publish, require

REPOSITORY = "https://github.com/weftcrm/weft"
DOCKERFILE = "deploy/test-server/Dockerfile"
LIFETIME = 7 * 86400
SHA = r"[0-9a-f]{40}"
HASH = r"[0-9a-f]{64}"
PSS = padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32)
PREHASHED = utils.Prehashed(hashes.SHA256())


def number(version):
    require(re.fullmatch(r"(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}", version),
            "expected a numeric version with three components")
    return tuple(map(int, version.split(".")))


def read(path, limit=4 * 1024 * 1024):
    require(path.is_file() and not path.is_symlink(), f"missing or unsafe {path.name}")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    require(len(data) <= limit, f"oversized {path.name}")
    return data


def parse(raw):
    index = json.loads(raw)
    require(raw == encode(index) and set(index) == {"format", "serial", "issued", "expires", "releases"}
            and index["format"] == "weft-index-v1", "invalid index")
    require(all(type(index[k]) is int and index[k] > 0 for k in ("serial", "issued", "expires"))
            and 0 < index["expires"] - index["issued"] <= LIFETIME, "invalid index lifetime or serial")
    releases = index["releases"]
    require(isinstance(releases, list) and 0 < len(releases) <= index["serial"], "invalid history")
    last, commits, images = (), set(), set()
    for entry in releases:
        require(set(entry) == {"version", "commit", "image", "checksums"}
                and re.fullmatch(SHA, entry["commit"]) and re.fullmatch(HASH, entry["image"])
                and re.fullmatch(HASH, entry["checksums"]), "invalid release")
        version = number(entry["version"])
        require(version > last and entry["commit"] not in commits and entry["image"] not in images,
                "repeated or older release")
        commits.add(entry["commit"])
        images.add(entry["image"])
        last = version
    return index


def advance(previous, candidate):
    old = previous["releases"]
    require(candidate == previous or (candidate["serial"] > previous["serial"]
            and candidate["issued"] >= previous["issued"]), "stale or conflicting index")
    require(candidate["releases"][:len(old)] == old, "withdrawn or changed release")


def checksums(image, provenance, notes):
    return (f"{image}  image.tar\n{digest(provenance)}  provenance.json\n"
            f"{digest(notes)}  NOTES.md\n").encode()


@contextmanager
def source_archive(checkout, commit):
    """Use only the commit's attributes. Never inherit info/attributes, templates or user filters."""
    require(re.fullmatch(SHA, commit), "expected a full SHA")
    with tempfile.TemporaryDirectory() as tmp:
        clone = Path(tmp) / "repo"
        archive = Path(tmp) / "source.tar"
        env = dict(PATH=os.defpath, HOME=tmp, GIT_CONFIG_NOSYSTEM="1", GIT_ATTR_NOSYSTEM="1")
        subprocess.run(["git", "clone", "--quiet", "--local", "--bare", "--no-hardlinks", "--no-tags",
                        "--template=", checkout.resolve(), clone], env=env, check=True)
        subprocess.run(["git", "--no-replace-objects", "archive", "--format=tar", "-o", archive, commit],
                       cwd=clone, env=env, check=True)
        yield archive


def check_context(buildkit, archive, commit, version):
    invocation = buildkit["invocation"]
    source = invocation["configSource"]
    require(source["entryPoint"] == DOCKERFILE
            and invocation["parameters"]["args"] == {
                "build-arg:WEFT_VERSION": commit,
                "label:org.opencontainers.image.revision": commit,
                "label:org.opencontainers.image.version": version,
            }, "unexpected build inputs")
    expected = {"sha256": fingerprint(archive)}
    require(source["digest"] == expected and
            [m["digest"] for m in buildkit["materials"] if m["uri"] == source["uri"]] == [expected],
            "build context does not match the commit")


def check_config(archive, config_digest, commit, version):
    # Inspect the single image without unpacking any path or loading it into Docker.
    with tarfile.open(archive, "r:") as tar:
        def member(name):
            matches = [m for m in tar if m.name == name]
            require(len(matches) == 1 and matches[0].isfile() and matches[0].size <= 4 * 1024 * 1024,
                    "invalid Docker archive member")
            return tar.extractfile(matches[0]).read()

        manifest = json.loads(member("manifest.json"))
        require(len(manifest) == 1, "expected one Docker image")
        path = manifest[0]["Config"]
        require(re.fullmatch("blobs/sha256/" + HASH, path), "invalid image configuration path")
        raw = member(path)
        actual = digest(raw)
        require(path == "blobs/sha256/" + actual and config_digest == "sha256:" + actual,
                "image configuration digest mismatch")
        config = json.loads(raw)
        labels = config["config"]["Labels"]
        require(config["architecture"] == "amd64" and config["os"] == "linux"
                and labels["org.opencontainers.image.revision"] == commit
                and labels["org.opencontainers.image.version"] == version
                and f"WEFT_VERSION={commit}" in config["config"]["Env"], "unexpected image configuration")


def verify_files(bundle, entry, key, checkout):
    # Authenticate the archive itself as well as the statement linking it to the source.
    sums = read(bundle / "SHA256SUMS")
    require(digest(sums) == entry["checksums"], "unexpected checksums")
    key.verify(read(bundle / "SHA256SUMS.sig", 1024), sums, PSS, hashes.SHA256())
    provenance = read(bundle / "provenance.json")
    require(checksums(entry["image"], provenance, read(bundle / "NOTES.md")) == sums,
            "changed provenance, notes or image digest")
    source = json.loads(provenance)
    require(all(source[k] == entry[k] for k in ("commit", "version", "image")),
            "provenance disagrees with index")
    build = source["build"]
    require(source["repository"] == REPOSITORY and source["platform"] == "linux/amd64"
            and source["dockerfile"] == DOCKERFILE and set(build) == {"buildkit", "configDigest"},
            "unexpected build inputs")
    with source_archive(checkout, entry["commit"]) as context:
        check_context(build["buildkit"], context, entry["commit"], entry["version"])
    archive = bundle / "image.tar"
    require(archive.is_file() and not archive.is_symlink(), "missing or unsafe image")
    image = fingerprint(archive)
    require(image == entry["image"], "unexpected image")
    key.verify(read(bundle / "image.tar.sig", 1024), bytes.fromhex(image), PSS, PREHASHED)
    check_config(archive, build["configDigest"], entry["commit"], entry["version"])


def verify(trust, bundle, commit, checkout=ROOT):
    # Lock the directory. Replacing the checkpoint would invalidate a lock on the file.
    fd = os.open(trust, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        require(not os.fstat(fd).st_mode & 0o077 and os.fstat(fd).st_uid == os.geteuid(),
                "need a private trust directory")
        key = serialization.load_pem_public_key(read(trust / "index.pub"))
        image = serialization.load_pem_public_key(read(trust / "image.pub"))
        require(isinstance(key, ed25519.Ed25519PublicKey) and isinstance(image, rsa.RSAPublicKey)
                and image.key_size >= 3072, "wrong signing keys")
        raw = read(bundle / "index.json")
        key.verify(read(bundle / "index.json.sig", 64), raw)
        index = parse(raw)
        checkpoint = trust / "checkpoint.json"
        advance(parse(read(checkpoint)), index)
        entry = index["releases"][-1]
        require(entry["commit"] == commit, "checkout is not the selected release")
        require(index["issued"] <= time.time() < index["expires"], "future or expired index")
        verify_files(bundle, entry, image, checkout)
        require(index["issued"] <= time.time() < index["expires"], "future or expired index")
        with publish(checkpoint) as out:
            out.write(raw)
        return entry
    finally:
        os.close(fd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("trust", type=Path)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("commit", help="full SHA of the intended release checkout")
    parser.add_argument("--checkout", type=Path, default=ROOT, help="local Git checkout containing the commit")
    args = parser.parse_args()
    try:
        result = verify(args.trust, args.bundle, args.commit, args.checkout)
    except InvalidSignature:
        sys.exit("Weft refused the signature")
    except (Closed, OSError, ValueError, KeyError, TypeError, tarfile.TarError, subprocess.CalledProcessError) as error:
        sys.exit(f"Weft refused the release: {error}")
    print("Verified", result["version"], result["commit"], "sha256:" + result["image"])
