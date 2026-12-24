#!/usr/bin/env bash
set -euo pipefail

tool=cargo-audit
version=${CI_CARGO_AUDIT_VERSION:-}
source "$(dirname -- "${BASH_SOURCE[0]}")/install-cargo-binary.sh"

target=''
binary=cargo-audit
extension=tgz
system=$(uname -s)
machine=$(uname -m)
case "$system/$machine" in
  Darwin/arm64) target=aarch64-apple-darwin ;;
  Darwin/x86_64) target=x86_64-apple-darwin ;;
  Linux/x86_64|Linux/aarch64)
    libc=''
    if getconf GNU_LIBC_VERSION >/dev/null 2>&1; then libc=gnu
    else
      libc_output=$(ldd --version 2>&1 || true)
      if [[ "$libc_output" == *musl* ]]; then libc=musl; fi
    fi
    if [[ "$libc" == gnu ]]; then
      if [[ "$machine" == x86_64 ]]; then target=x86_64-unknown-linux-gnu; else target=aarch64-unknown-linux-gnu; fi
    elif [[ "$libc" == musl && "$machine" == x86_64 ]]; then target=x86_64-unknown-linux-musl; fi
    ;;
  MINGW*/x86_64|MSYS*/x86_64)
    target=x86_64-pc-windows-msvc; binary=cargo-audit.exe; extension=zip
    ;;
esac

stem="cargo-audit-$target-v$version"
install_cargo_binary "$target" "$binary" "$stem.$extension" "$stem/$binary" \
  "https://github.com/rustsec/rustsec/releases/download/cargo-audit/v$version"
