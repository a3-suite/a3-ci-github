"""Assemble a shared POSIX wrapper, then finalize evidence after verification."""

from __future__ import annotations

import argparse
import json
import re
import shlex
import sys
from pathlib import Path
from urllib.parse import urlsplit

from builder_common import (
    CANDIDATE_RECORD_NAME,
    AssemblyError,
    _embed_runtime_values,
    _read_json_object,
    _read_regular_file,
    _read_source_snapshot,
    _require_new_output,
    _require_unfinalized_output,
    _sha256,
    _snapshot_source,
    _write_candidate_record,
    _write_final_evidence,
    _write_source_snapshot,
)

BUILDER_IDENTITY = "installer.github-release-native-shared.script-builder.v2"
SOURCE_ENTRYPOINT = "install.sh"
SUPPORTED_PLATFORMS = ("linux-x86_64", "macos-arm64")
PLACEHOLDER_PATTERN = re.compile(r"<[^<>]+>")


def _validate_asset_name(asset_name: str) -> None:
    if (
        Path(asset_name).name != asset_name
        or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*\.sh", asset_name) is None
    ):
        raise AssemblyError("asset name must be a safe shell script basename")


def _validate_installer_url(url: str, platform: str, installer_name: str) -> None:
    parsed = urlsplit(url)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise AssemblyError(f"installer url must be a fixed https url: {platform}")
    if not parsed.path.endswith(f"/{installer_name}"):
        raise AssemblyError(
            f"installer url must end with the installer asset name: {platform}"
        )


def _parse_assignments(values: list[str], label: str) -> dict[str, str]:
    assignments: dict[str, str] = {}
    for value in values:
        key, separator, raw = value.partition("=")
        if not separator or not key or not raw:
            raise AssemblyError(f"{label} must use <platform>=<value>: {value}")
        if key in assignments:
            raise AssemblyError(f"duplicate {label}: {key}")
        assignments[key] = raw
    return assignments


def _platform_prefix(platform: str) -> str:
    return "P_" + platform.replace("-", "_")


def _render_wrapper(source: bytes, entries: list[tuple[str, str, str]]) -> bytes:
    lines: list[str] = []
    for platform, url, checksum in sorted(entries):
        prefix = _platform_prefix(platform)
        lines.append(f"{prefix}_INSTALLER_URL={shlex.quote(url)}")
        lines.append(f"{prefix}_INSTALLER_CHECKSUM={shlex.quote(checksum)}")
    return _embed_runtime_values(source, "\n".join(lines).encode(), "wrapper")


def _validate_platform_installer(
    platform: str, installer_path: Path, installer_url: str
) -> dict[str, str]:
    if platform not in SUPPORTED_PLATFORMS:
        raise AssemblyError(f"unsupported wrapper platform: {platform}")
    if installer_path.suffix != ".sh":
        raise AssemblyError(f"platform installer must be a .sh asset: {platform}")
    installer_name = installer_path.name
    _validate_installer_url(installer_url, platform, installer_name)
    checksum = _sha256(_read_regular_file(installer_path, "platform installer"))
    return {
        "installer_name": installer_name,
        "installer_url": installer_url,
        "installer_checksum": f"sha256:{checksum}",
    }


def assemble_candidate(
    *,
    source_dir: Path,
    installer_paths: dict[str, Path],
    installer_urls: dict[str, str],
    output_dir: Path,
    asset_name: str,
    source_revision: str,
    assembly_id: str,
) -> dict[str, str]:
    """Build a deterministic shared wrapper embedding verified payloads."""
    _require_new_output(output_dir)
    if set(installer_paths) != set(SUPPORTED_PLATFORMS):
        raise AssemblyError(
            "shared wrapper requires both supported platforms: "
            + ", ".join(SUPPORTED_PLATFORMS)
        )
    if set(installer_urls) != set(SUPPORTED_PLATFORMS):
        raise AssemblyError("installer urls must cover both supported platforms")
    _validate_asset_name(asset_name)

    installers: dict[str, dict[str, str]] = {}
    for platform in SUPPORTED_PLATFORMS:
        installers[platform] = _validate_platform_installer(
            platform, installer_paths[platform], installer_urls[platform]
        )

    snapshot = _snapshot_source(source_dir)
    source_files = {
        path.as_posix(): (payload, mode) for path, payload, mode in snapshot
    }
    if SOURCE_ENTRYPOINT not in source_files:
        raise AssemblyError(f"wrapper source is missing {SOURCE_ENTRYPOINT}")
    entrypoint, _ = source_files[SOURCE_ENTRYPOINT]
    entries = [
        (
            platform,
            data["installer_url"],
            data["installer_checksum"].removeprefix("sha256:"),
        )
        for platform, data in installers.items()
    ]
    wrapper_bytes = _render_wrapper(entrypoint, entries)

    output_dir.mkdir()
    asset_path = output_dir / asset_name
    asset_path.write_bytes(wrapper_bytes)
    asset_path.chmod(0o755)
    _write_source_snapshot(output_dir, snapshot)
    return _write_candidate_record(
        output_dir,
        asset_name,
        {
            "assembly_id": assembly_id,
            "builder_identity": BUILDER_IDENTITY,
            "platform_installers": installers,
            "source_revision": source_revision,
        },
    )


def _read_snapshot_entrypoint(output_dir: Path) -> bytes:
    for relative_path, payload, _ in _read_source_snapshot(output_dir):
        if relative_path.as_posix() == SOURCE_ENTRYPOINT:
            return payload
    raise AssemblyError("candidate source snapshot must be a readable ZIP")


def finalize_evidence(
    *, output_dir: Path, verification_evidence_path: Path
) -> dict[str, str]:
    """Finalize evidence after verification of the exact candidate wrapper."""
    _require_unfinalized_output(output_dir)

    _, candidate = _read_json_object(
        output_dir / CANDIDATE_RECORD_NAME, "candidate record"
    )
    if candidate.get("builder_identity") != BUILDER_IDENTITY:
        raise AssemblyError("candidate builder identity mismatch")
    asset_name = candidate.get("asset_name")
    asset_checksum = candidate.get("asset_checksum")
    source_revision = candidate.get("source_revision")
    assembly_id = candidate.get("assembly_id")
    if (
        not isinstance(asset_name, str)
        or not asset_name
        or not isinstance(asset_checksum, str)
        or not asset_checksum
        or not isinstance(source_revision, str)
        or not source_revision
        or not isinstance(assembly_id, str)
        or not assembly_id
    ):
        raise AssemblyError("candidate record is incomplete")
    _validate_asset_name(asset_name)
    installers = candidate.get("platform_installers")
    if not isinstance(installers, dict) or set(installers) != set(SUPPORTED_PLATFORMS):
        raise AssemblyError("candidate record must list both platform installers")

    asset_path = output_dir / asset_name
    asset_bytes = _read_regular_file(asset_path, "candidate wrapper")
    if f"sha256:{_sha256(asset_bytes)}" != asset_checksum:
        raise AssemblyError("candidate wrapper checksum mismatch")

    entrypoint = _read_snapshot_entrypoint(output_dir)
    entries: list[tuple[str, str, str]] = []
    for platform, data in installers.items():
        if not isinstance(data, dict):
            raise AssemblyError("candidate platform installer entry is invalid")
        url = data.get("installer_url")
        checksum = data.get("installer_checksum")
        name = data.get("installer_name")
        if (
            not isinstance(url, str)
            or not url
            or not isinstance(checksum, str)
            or not checksum
            or not isinstance(name, str)
            or not name
        ):
            raise AssemblyError("candidate platform installer entry is incomplete")
        _validate_installer_url(url, platform, name)
        if not re.fullmatch(r"sha256:[0-9a-fA-F]{64}", checksum):
            raise AssemblyError("candidate platform installer checksum is invalid")
        entries.append((platform, url, checksum.removeprefix("sha256:")))
    if _render_wrapper(entrypoint, entries) != asset_bytes:
        raise AssemblyError("candidate wrapper does not match source and payloads")

    verification_bytes, verification = _read_json_object(
        verification_evidence_path, "post-assembly verification evidence"
    )
    if verification.get("status") != "passed":
        raise AssemblyError("verification evidence status must be passed")
    suite = verification.get("suite")
    if not isinstance(suite, str) or not suite:
        raise AssemblyError("verification evidence suite is required")
    if verification.get("wrapper_checksum") != asset_checksum:
        raise AssemblyError("verification evidence wrapper checksum mismatch")
    if verification.get("source_revision") != source_revision:
        raise AssemblyError("verification evidence source revision mismatch")
    expected_checksums = {
        platform: data["installer_checksum"] for platform, data in installers.items()
    }
    if verification.get("platform_installer_checksums") != expected_checksums:
        raise AssemblyError("verification evidence platform checksum mismatch")

    return _write_final_evidence(
        output_dir,
        verification_bytes,
        {
            "assembly_id": assembly_id,
            "asset_checksum": asset_checksum,
            "asset_name": asset_name,
            "builder_identity": BUILDER_IDENTITY,
            "platform_installers": installers,
            "source_revision": source_revision,
        },
        {
            "platform_installer_checksums": expected_checksums,
            "source_revision": source_revision,
            "status": "passed",
            "suite": suite,
            "wrapper_checksum": asset_checksum,
        },
    )


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Assemble a shared POSIX wrapper and finalize verified evidence."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    assemble_parser = commands.add_parser("assemble")
    assemble_parser.add_argument("--source-dir", type=Path, required=True)
    assemble_parser.add_argument("--output-dir", type=Path, required=True)
    assemble_parser.add_argument("--asset-name", required=True)
    assemble_parser.add_argument("--source-revision", required=True)
    assemble_parser.add_argument("--assembly-id", required=True)
    assemble_parser.add_argument(
        "--platform-installer",
        action="append",
        default=[],
        help="<platform>=<path> for a verified platform installer payload",
    )
    assemble_parser.add_argument(
        "--installer-url",
        action="append",
        default=[],
        help="<platform>=<fixed https url> for the published platform installer",
    )
    finalize_parser = commands.add_parser("finalize")
    finalize_parser.add_argument("--output-dir", type=Path, required=True)
    finalize_parser.add_argument("--verification-evidence", type=Path, required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    """Run wrapper assembly or evidence finalization."""
    args = _parser().parse_args(argv)
    try:
        if args.command == "assemble":
            paths = _parse_assignments(args.platform_installer, "platform-installer")
            urls = _parse_assignments(args.installer_url, "installer-url")
            result = assemble_candidate(
                source_dir=args.source_dir,
                installer_paths={key: Path(value) for key, value in paths.items()},
                installer_urls=urls,
                output_dir=args.output_dir,
                asset_name=args.asset_name,
                source_revision=args.source_revision,
                assembly_id=args.assembly_id,
            )
        else:
            result = finalize_evidence(
                output_dir=args.output_dir,
                verification_evidence_path=args.verification_evidence,
            )
    except (AssemblyError, OSError) as error:
        sys.stderr.write(f"error: {error}\n")
        return 2
    sys.stdout.write(json.dumps(result, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
