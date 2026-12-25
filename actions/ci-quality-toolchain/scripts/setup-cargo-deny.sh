#!/usr/bin/env bash
set -euo pipefail

tool=cargo-deny
version=${CI_CARGO_DENY_VERSION:-}
source "$(dirname -- "${BASH_SOURCE[0]}")/install-cargo-binary.sh"

target=''
binary=cargo-deny
system=$(uname -s)
machine=$(uname -m)
case "$system/$machine" in
  Darwin/arm64) target=aarch64-apple-darwin ;;
  Darwin/x86_64) target=x86_64-apple-darwin ;;
  # Upstream publishes only statically linked musl builds for Linux, which also run on glibc runners.
  Linux/x86_64) target=x86_64-unknown-linux-musl ;;
  Linux/aarch64) target=aarch64-unknown-linux-musl ;;
  MINGW*/x86_64|MSYS*/x86_64) target=x86_64-pc-windows-msvc; binary=cargo-deny.exe ;;
esac

stem="cargo-deny-$version-$target"
install_cargo_binary "$target" "$binary" "$stem.tar.gz" "$stem/$binary" \
  "https://github.com/EmbarkStudios/cargo-deny/releases/download/$version"
