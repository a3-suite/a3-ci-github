"""Shared helpers for installer assembly builders."""

from __future__ import annotations

import hashlib
import json
import stat
import zipfile
from pathlib import Path, PurePosixPath

FIXED_ZIP_TIMESTAMP = (1980, 1, 1, 0, 0, 0)
CANDIDATE_RECORD_NAME = "installer-asset-candidate.json"
VERIFICATION_RECORD_NAME = "installer-verification-evidence.json"
EVIDENCE_RECORD_NAME = "installer-asset-evidence.json"
SOURCE_SNAPSHOT_NAME = ".installer-source.zip"
RUNTIME_VALUES_MARKER = "# __INSTALLER_RUNTIME_VALUES__"


class AssemblyError(ValueError):
    """Report invalid or unsafe installer assembly input."""


def _sha256(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _normalize_source_bytes(payload: bytes, label: str) -> bytes:
    """Bind assembly inputs to LF line endings so checksums ignore checkout EOL.

    A checkout that converts line endings would otherwise change the source
    snapshot digest, the rendered asset, and the value embedded as the last
    runtime value, which leaves a trailing carriage return in the asset.
    """
    try:
        payload.decode("utf-8")
    except UnicodeDecodeError as error:
        raise AssemblyError(f"{label} must be UTF-8 text") from error
    return payload.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def _read_regular_file(path: Path, label: str) -> bytes:
    if path.is_symlink() or not path.is_file():
        raise AssemblyError(f"{label} must be a regular non-symlink file: {path}")
    return path.read_bytes()


def _read_json_object(path: Path, label: str) -> tuple[bytes, dict[str, object]]:
    payload = _read_regular_file(path, label)
    try:
        value = json.loads(payload)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise AssemblyError(f"{label} must be a UTF-8 JSON object: {path}") from error
    if not isinstance(value, dict):
        raise AssemblyError(f"{label} must be a JSON object: {path}")
    return payload, value


def _snapshot_source(source_dir: Path) -> list[tuple[PurePosixPath, bytes, int]]:
    if source_dir.is_symlink() or not source_dir.is_dir():
        raise AssemblyError(
            f"installer source must be a non-symlink directory: {source_dir}"
        )

    snapshot: list[tuple[PurePosixPath, bytes, int]] = []
    for path in sorted(
        source_dir.rglob("*"),
        key=lambda item: item.relative_to(source_dir).as_posix(),
    ):
        if path.is_symlink():
            raise AssemblyError(f"installer source must not contain symlinks: {path}")
        if path.is_dir():
            continue
        if not path.is_file():
            raise AssemblyError(f"installer source contains a non-regular file: {path}")
        relative_path = PurePosixPath(path.relative_to(source_dir).as_posix())
        mode = stat.S_IMODE(path.stat().st_mode)
        archive_mode = 0o755 if mode & 0o111 else 0o644
        payload = _normalize_source_bytes(
            path.read_bytes(), f"installer source {relative_path}"
        )
        snapshot.append((relative_path, payload, archive_mode))

    if not snapshot:
        raise AssemblyError("installer source must contain at least one regular file")
    return snapshot


def _source_checksum(snapshot: list[tuple[PurePosixPath, bytes, int]]) -> str:
    digest = hashlib.sha256()
    for relative_path, payload, mode in snapshot:
        digest.update(relative_path.as_posix().encode())
        digest.update(b"\0")
        digest.update(f"{mode:o}".encode())
        digest.update(b"\0")
        digest.update(hashlib.sha256(payload).digest())
    return digest.hexdigest()


def _zip_info(name: str, mode: int) -> zipfile.ZipInfo:
    info = zipfile.ZipInfo(name, FIXED_ZIP_TIMESTAMP)
    info.create_system = 3
    info.compress_type = zipfile.ZIP_STORED
    info.external_attr = (stat.S_IFREG | mode) << 16
    return info


def _json_bytes(payload: dict[str, object]) -> bytes:
    return (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode()


def _write_json(path: Path, payload: dict[str, object]) -> bytes:
    encoded = _json_bytes(payload)
    path.write_bytes(encoded)
    return encoded


def _checksum_bytes(digest: str, filename: str) -> bytes:
    return f"{digest}  {filename}\n".encode("utf-8")


def _write_source_snapshot(
    output_dir: Path, snapshot: list[tuple[PurePosixPath, bytes, int]]
) -> None:
    with zipfile.ZipFile(output_dir / SOURCE_SNAPSHOT_NAME, mode="x") as archive:
        for relative_path, payload, mode in snapshot:
            archive.writestr(_zip_info(relative_path.as_posix(), mode), payload)


def _read_source_snapshot(output_dir: Path) -> list[tuple[PurePosixPath, bytes, int]]:
    _read_regular_file(output_dir / SOURCE_SNAPSHOT_NAME, "candidate source snapshot")
    try:
        with zipfile.ZipFile(output_dir / SOURCE_SNAPSHOT_NAME) as archive:
            entries = archive.infolist()
            names = [entry.filename for entry in entries]
            if len(names) != len(set(names)):
                raise AssemblyError("source snapshot contains duplicate entries")
            if not entries:
                raise AssemblyError("source snapshot is empty")
            snapshot = []
            for entry in sorted(entries, key=lambda item: item.filename):
                relative_name = entry.filename
                # ZipInfo.filename is truncated at NUL; orig_filename keeps the stored name.
                if (
                    entry.orig_filename != relative_name
                    or stat.S_IFMT(entry.external_attr >> 16) not in {0, stat.S_IFREG}
                    or entry.is_dir()
                    or not PurePosixPath(relative_name).parts
                    or PurePosixPath(relative_name).as_posix() != relative_name
                    or PurePosixPath(relative_name).is_absolute()
                    or ".." in PurePosixPath(relative_name).parts
                ):
                    raise AssemblyError("source snapshot contains an unsafe path")
                mode = 0o755 if (entry.external_attr >> 16) & 0o111 else 0o644
                snapshot.append(
                    (PurePosixPath(relative_name), archive.read(entry), mode)
                )
    except (KeyError, zipfile.BadZipFile) as error:
        raise AssemblyError(
            "candidate source snapshot must be a readable ZIP"
        ) from error
    return snapshot


def _embed_runtime_values(source: bytes, config: bytes, label: str) -> bytes:
    marker = RUNTIME_VALUES_MARKER.encode()
    if source.count(marker) != 1:
        raise AssemblyError(f"{label} source must contain one runtime values marker")
    return source.replace(marker, config.rstrip(b"\n"))


def _require_new_output(output_dir: Path) -> None:
    if output_dir.exists():
        raise AssemblyError(f"output directory already exists: {output_dir}")
    if not output_dir.parent.is_dir():
        raise AssemblyError(
            f"output parent directory does not exist: {output_dir.parent}"
        )


def _write_candidate_record(
    output_dir: Path, asset_name: str, record: dict[str, object]
) -> dict[str, str]:
    """Bind the written candidate asset to its checksum file and record."""
    asset_checksum = _sha256((output_dir / asset_name).read_bytes())
    (output_dir / f"{asset_name}.sha256").write_bytes(
        _checksum_bytes(asset_checksum, asset_name)
    )
    _write_json(
        output_dir / CANDIDATE_RECORD_NAME,
        {
            **record,
            "asset_checksum": f"sha256:{asset_checksum}",
            "asset_name": asset_name,
        },
    )
    return {
        "asset": asset_name,
        "asset_checksum": f"sha256:{asset_checksum}",
        "candidate": CANDIDATE_RECORD_NAME,
    }


def _require_unfinalized_output(output_dir: Path) -> None:
    if output_dir.is_symlink() or not output_dir.is_dir():
        raise AssemblyError(
            f"candidate output must be a non-symlink directory: {output_dir}"
        )
    final_paths = [
        output_dir / VERIFICATION_RECORD_NAME,
        output_dir / EVIDENCE_RECORD_NAME,
        output_dir / f"{EVIDENCE_RECORD_NAME}.sha256",
    ]
    if any(path.exists() or path.is_symlink() for path in final_paths):
        raise AssemblyError("final evidence output already exists")


def _write_final_evidence(
    output_dir: Path,
    verification_bytes: bytes,
    record: dict[str, object],
    verification_result: dict[str, object],
) -> dict[str, str]:
    """Record the verification evidence and bind it to the candidate record."""
    (output_dir / VERIFICATION_RECORD_NAME).write_bytes(verification_bytes)
    evidence_bytes = _write_json(
        output_dir / EVIDENCE_RECORD_NAME,
        {
            **record,
            "verification_result": {
                **verification_result,
                "evidence_checksum": f"sha256:{_sha256(verification_bytes)}",
                "evidence_file": VERIFICATION_RECORD_NAME,
            },
        },
    )
    evidence_checksum = _sha256(evidence_bytes)
    (output_dir / f"{EVIDENCE_RECORD_NAME}.sha256").write_bytes(
        _checksum_bytes(evidence_checksum, EVIDENCE_RECORD_NAME)
    )
    return {
        "asset": str(record["asset_name"]),
        "asset_checksum": str(record["asset_checksum"]),
        "evidence": EVIDENCE_RECORD_NAME,
        "evidence_checksum": f"sha256:{evidence_checksum}",
    }
