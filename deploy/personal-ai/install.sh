#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
# Only verify and install. Never run downloaded installers or archive scripts.
set -eu
cd "${EXECUTOR_DIR:?absolute installation directory}"
mkdir -p programs
chmod 0755 programs
tmp=$(mktemp -d ./programs/.install.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
fetch() {
  curl --proto '=https' --proto-redir '=https' --retry 2 -fsSL "$1" -o "$tmp/release"
  printf '%s  %s\n' "$2" "$tmp/release" | "$3" -c -
  if [ "$#" = 4 ]; then
    tar -xOzf "$tmp/release" "$4" > "$tmp/program"
  else
    mv "$tmp/release" "$tmp/program"
  fi
  chmod 0555 "$tmp/program"
  mv "$tmp/program" "programs/$name"
}
name=claude
fetch https://downloads.claude.ai/claude-code-releases/2.1.354/linux-x64/claude \
  90de4f327e39b750d9592f5c5254b398f43b5dbc6faa91dc688b7006966ed7e5 sha256sum
name=agy
fetch https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.1-5833254750781440/linux-x64/cli_linux_x64.tar.gz \
  30b9f46b8d3574f6b264ea4599d98ef026e32b46e0bcb1605221d8e2796968adf7ab5e5fafefde73719bca5fc3cc481fdc2716061d0463c76961533e3ebcf2c0 sha512sum antigravity
name=codex
fetch https://registry.npmjs.org/@openai/codex/-/codex-0.179.0-linux-x64.tgz \
  e3edec707b872f22e4c2f7ae20489f4ef05e349abe3fae98d52fdefdbe83849d3b7a0a1bb34ca37cba83b7878b82b287a868e364e6463c2ec3e84c6519604ca8 sha512sum package/vendor/x86_64-unknown-linux-musl/bin/codex
name=grok
fetch https://x.ai/cli/grok-1.0.116-linux-x86_64 \
  96b7d436d7405eb8b4da5ad5fd9f97c900b8d63175682aa41db119a5ec1c29c0 sha256sum
