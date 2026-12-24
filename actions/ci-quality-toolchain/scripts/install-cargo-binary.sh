# Sourced by setup-cargo-*.sh, which set tool and version and choose the published target.
# shellcheck shell=bash disable=SC2154
fail() { echo "quality-toolchain-$tool-$1" >&2; exit 1; }
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$ ]] || fail version-invalid

# An empty target or an asset without a pinned digest falls back to a locked source build.
install_cargo_binary() {
  local target=$1 binary=$2 asset=$3 member=$4 release_url=$5
  local expected='' script_directory digest name extra
  script_directory=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
  while read -r digest name extra; do
    if [[ -n "$target" && "$name" == "$asset" ]]; then
      [[ -z "$expected" && -z "$extra" && "$digest" =~ ^[0-9a-f]{64}$ ]] || fail digest-invalid
      expected=$digest
    fi
  done < "$script_directory/$tool-sha256sums.txt"
  if [[ -z "$expected" ]]; then
    echo "$tool $version: no pinned binary for this target; installing from source"
    exec cargo install "$tool" --locked --version "$version"
  fi

  [[ -n "${RUNNER_TEMP:-}" && -n "${GITHUB_PATH:-}" ]] || fail runner-path-missing
  local temp_root=$RUNNER_TEMP github_path=$GITHUB_PATH windows=false
  local extract=(tar -xzOf)
  if [[ "$binary" == *.exe ]]; then
    windows=true
    temp_root=$(cygpath -u "$temp_root")
    github_path=$(cygpath -u "$github_path")
  fi
  if [[ "$asset" == *.zip ]]; then
    [[ -n "${SYSTEMROOT:-}" ]] || fail windows-system-root-missing
    # Git Bash also supplies GNU tar.exe, which cannot read ZIP archives.
    extract=("$(cygpath -u "$SYSTEMROOT")/System32/tar.exe" -xOf)
  fi
  # The EXIT trap runs outside this function, so its state cannot be local.
  retain=false
  directory=$(mktemp -d "$temp_root/$tool-bin-XXXXXX")
  installed_archive=$directory/$asset
  installed_binary=$directory/$binary
  trap cleanup_cargo_binary EXIT
  curl --fail --location --silent --show-error --connect-timeout 10 --max-time 60 --output "$installed_archive" "$release_url/$asset" || fail download-failed
  local observed
  if command -v sha256sum >/dev/null 2>&1; then
    observed=$(sha256sum "$installed_archive")
  else
    observed=$(shasum -a 256 "$installed_archive")
  fi
  [[ "${observed%% *}" == "$expected" ]] || fail checksum-mismatch
  # Extract only the executable after the complete archive has passed its digest check.
  "${extract[@]}" "$installed_archive" "$member" > "$installed_binary" || fail extraction-failed
  [[ -s "$installed_binary" ]] || fail extraction-failed
  chmod 700 "$installed_binary"
  unlink "$installed_archive"
  observed=$("$installed_binary" --version) || fail version-mismatch
  observed=${observed%$'\r'}
  [[ "$observed" == "$tool $version" ]] || fail version-mismatch
  local export_directory=$directory
  if [[ "$windows" == true ]]; then export_directory=$(cygpath -w "$directory"); fi
  printf '%s\n' "$export_directory" >> "$github_path"
  retain=true
  echo "$tool $version: installed verified $target binary"
}

# The directory contains only this invocation's archive and executable.
cleanup_cargo_binary() {
  if [[ "$retain" != true ]]; then
    [[ ! -f "$installed_archive" ]] || unlink "$installed_archive"
    [[ ! -f "$installed_binary" ]] || unlink "$installed_binary"
    rmdir "$directory"
  fi
}
