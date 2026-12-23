"""Exercise the assembled Unix and PowerShell installer entrypoints."""

from __future__ import annotations

import hashlib
import io
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile
from pathlib import Path

BUNDLE_ROOT = Path(__file__).resolve().parents[1]
BUILDER = BUNDLE_ROOT / "src/build-installer.py"
SOURCE = BUNDLE_ROOT / "src/platform"
TEMPLATE = BUNDLE_ROOT.parents[1] / "skills/ci-release-installer/assets/templates/native-manifest.template.json"
REVISION = "0123456789abcdef0123456789abcdef01234567"


def _temporary_directory() -> tempfile.TemporaryDirectory[str]:
    temp_root = BUNDLE_ROOT / "tests/tmp"
    if temp_root.is_symlink():
        raise RuntimeError("test temporary root must not be a symlink")
    temp_root.mkdir(parents=True, exist_ok=True)
    return tempfile.TemporaryDirectory(dir=temp_root)


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def fail_temporary_work_removal(root: Path) -> Path:
    """Provide an rm that removes the installer work directory but reports a failure."""
    fake_bin = root / "failing-rm"
    fake_bin.mkdir()
    fake_rm = fake_bin / "rm"
    fake_rm.write_text(
        "#!/bin/sh\n"
        '[ "$1" = -rf ] && [ -f "$2/manifest.json" ] || exec /bin/rm "$@"\n'
        '/bin/rm "$@"\n'
        "exit 1\n",
        encoding="utf-8",
    )
    fake_rm.chmod(0o755)
    return fake_bin


def _windows_powershell() -> str:
    """Select the engine under test, defaulting to Windows' built-in engine."""
    return os.environ.get("CI_INSTALLER_POWERSHELL", "powershell")


# test_level: e2e
# flow_id: provider-installer-native-runtime
class RuntimeInstallerTest(unittest.TestCase):
    """Check the assembled installer runtime against its public modes."""

    def _artifact(self, root: Path, *, name: str = "tool") -> Path:
        artifact = root / "tool.tar.gz"
        payload = b'#!/bin/sh\n[ "$1" = --help ]\n'
        with tarfile.open(artifact, "w:gz") as archive:
            info = tarfile.TarInfo(name)
            info.mode = 0o755
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
        return artifact

    def _bundle(
        self,
        root: Path,
        artifact: Path,
        *,
        version: str = "1.0.0",
        managed_root: Path | None = None,
        release_path: Path | None = None,
    ) -> tuple[Path, str, Path]:
        manifest = json.loads(TEMPLATE.read_text(encoding="utf-8"))
        managed = managed_root or root / "managed"
        manifest["releaseVersion"] = version
        manifest["targetPlatformId"] = (
            "windows-x86_64"
            if sys.platform == "win32"
            else "macos-arm64"
            if sys.platform == "darwin"
            else "linux-x86_64"
        )
        manifest["source"] = {
            "kind": "github-release",
            "owner": "example-org",
            "repository": "example-app",
            "fixedReference": f"v{version}",
        }
        manifest["artifact"] = {
            "url": f"https://github.com/example-org/example-app/releases/download/v{version}/{artifact.name}",
            "fileName": artifact.name,
            "checksum": f"sha256:{_sha(artifact)}",
        }
        manifest["placement"] = {
            "managedRoot": str(managed),
            "releasePath": str(release_path or managed / "releases" / version),
            "currentLink": str(managed / "current"),
        }
        manifest["activation"] = {"strategy": "active-pointer"}
        manifest["concurrency"] = {"lockPath": str(managed / "install.lock")}
        state = managed / "state" / "install.state"
        manifest["state"] = {"installStatePath": str(state)}
        manifest["compatibility"] = {"requiredInstallerVersion": "2"}
        manifest["provenance"] = {
            "sourceTag": f"v{version}",
            "sourceCommit": REVISION,
            "ciRunId": "assembly-1",
        }
        manifest_path = root / f"manifest-{version}.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        output = root / f"output-{version}"
        built = subprocess.run(
            [
                sys.executable,
                str(BUILDER),
                "assemble",
                "--source-dir",
                str(SOURCE),
                "--manifest",
                str(manifest_path),
                "--output-dir",
                str(output),
                "--asset-name",
                "installer.ps1" if sys.platform == "win32" else "installer.sh",
                "--source-revision",
                REVISION,
                "--assembly-id",
                "assembly-1",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(built.returncode, 0, built.stderr)
        return output, _sha(manifest_path), state

    def _run(
        self,
        bundle: Path,
        checksum: str,
        artifact: Path,
        *,
        mode: str,
        env: dict[str, str] | None = None,
        source_mode: str = "offline",
        smoke: bool = False,
        windows_fixture: tuple[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        if sys.platform == "win32":
            command = [
                _windows_powershell(),
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(bundle / "installer.ps1"),
            ]
            command += ["-Mode", mode, "-Source", source_mode, "-Json"]
            if source_mode == "offline":
                command += [
                    "-Manifest",
                    str(next(bundle.glob("manifest-*.json"))),
                    "-Artifact",
                    str(artifact),
                ]
            if smoke:
                command += ["-SmokeHelp"]
            if windows_fixture is not None:
                setup, cleanup = windows_fixture
                invocation = " ".join(self._ps_quote(argument) for argument in command)
                fixture = (
                    "$ErrorActionPreference = 'Stop'\n"
                    "try {\n"
                    f"  {setup}\n"
                    "  $ErrorActionPreference = 'Continue'\n"
                    f"  & {invocation}\n"
                    "  $fixtureExit = $LASTEXITCODE\n"
                    "} finally {\n"
                    "  $ErrorActionPreference = 'Stop'\n"
                    f"  {cleanup}\n"
                    "}\n"
                    "exit $fixtureExit\n"
                )
                command = [
                    _windows_powershell(), "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-Command", fixture,
                ]
        else:
            command = ["bash", str(bundle / "installer.sh")]
            command += ["--mode", mode, "--source", source_mode, "--json"]
            if source_mode == "offline":
                command += [
                    "--manifest",
                    str(next(bundle.glob("manifest-*.json"))),
                    "--artifact",
                    str(artifact),
                ]
            if smoke:
                command += ["--smoke-help"]
        return subprocess.run(
            command, capture_output=True, text=True, check=False, env=env
        )

    @staticmethod
    def _ps_quote(value: str | Path) -> str:
        """Quote a path for a single-quoted PowerShell string."""
        return "'" + str(value).replace("'", "''") + "'"

    def _assert_unsafe_archive_upgrade_rejected(
        self, *, drive_path: bool, overwrite: bool
    ) -> None:
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            windows = sys.platform == "win32"
            artifact = root / ("tool.zip" if windows else "tool.tar.gz")
            if windows:
                with zipfile.ZipFile(artifact, "w") as archive:
                    archive.writestr("tool.exe", b"binary")
            else:
                artifact = self._artifact(root)
            bundle, checksum, state = self._bundle(root, artifact)
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            pointer = state.parent.parent / "current"
            previous_pointer = pointer.read_bytes() if windows else os.readlink(pointer)
            previous_state = state.read_bytes()
            release = state.parent.parent / "releases/1.0.0"
            previous_release = {
                str(path.relative_to(release)): path.read_bytes()
                for path in release.rglob("*") if path.is_file()
            }
            outside = root / "outside"
            outside.mkdir()
            sentinel = outside / ("existing" if overwrite else "created")
            if overwrite:
                sentinel.write_bytes(b"existing data")
            entry = str(sentinel) if drive_path else f"../../../outside/{sentinel.name}"
            if windows:
                with zipfile.ZipFile(artifact, "w") as archive:
                    archive.writestr("tool.exe", b"binary")
                    archive.writestr(entry, b"unsafe data")
            else:
                with tarfile.open(artifact, "w:gz") as archive:
                    for name in ("tool", entry):
                        payload = b"unsafe data"
                        info = tarfile.TarInfo(name)
                        info.size = len(payload)
                        archive.addfile(info, io.BytesIO(payload))
            # Assemble after mutation so checksum validation accepts the archive.
            upgrade, upgrade_checksum, _ = self._bundle(root, artifact, version="2.0.0")
            work = root / "work"
            work.mkdir()
            environment = dict(os.environ, TMPDIR=str(work), TMP=str(work), TEMP=str(work))
            rejected = self._run(
                upgrade, upgrade_checksum, artifact, mode="upgrade", env=environment
            )
            self.assertEqual(rejected.returncode, 2, rejected.stderr)
            self.assertIn("unsafe archive path", rejected.stderr)
            self.assertEqual(
                pointer.read_bytes() if windows else os.readlink(pointer), previous_pointer
            )
            self.assertEqual(state.read_bytes(), previous_state)
            self.assertEqual({
                str(path.relative_to(release)): path.read_bytes()
                for path in release.rglob("*") if path.is_file()
            }, previous_release)
            self.assertFalse((release.parent / "2.0.0").exists())
            if overwrite:
                self.assertEqual(sentinel.read_bytes(), b"existing data")
            else:
                self.assertFalse(sentinel.exists())
            self.assertEqual(list(work.iterdir()), [])

    @unittest.skipUnless(
        sys.platform == "darwin" and platform.machine() == "arm64"
        or sys.platform.startswith("linux") and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_unsafe_archive_upgrade_preserves_existing_install(self) -> None:
        for overwrite in (False, True):
            with self.subTest(overwrite=overwrite):
                self._assert_unsafe_archive_upgrade_rejected(
                    drive_path=False, overwrite=overwrite
                )

    @unittest.skipUnless(sys.platform == "win32", "requires Windows runtime")
    def test_windows_unsafe_archive_upgrade_preserves_existing_install(self) -> None:
        for drive_path in (False, True):
            for overwrite in (False, True):
                with self.subTest(drive_path=drive_path, overwrite=overwrite):
                    self._assert_unsafe_archive_upgrade_rejected(
                        drive_path=drive_path, overwrite=overwrite
                    )

    def _run_iex(
        self,
        bundle: Path,
        artifact: Path,
        *,
        mode: str,
    ) -> subprocess.CompletedProcess[str]:
        """Run the built PowerShell installer in memory like `irm | iex`."""
        manifest = next(bundle.glob("manifest-*.json"))
        script = bundle / "installer.ps1"
        assignments = (
            f"$env:INSTALLER_MODE='{mode}'",
            "$env:INSTALLER_SOURCE='offline'",
            f"$env:INSTALLER_MANIFEST={self._ps_quote(manifest)}",
            f"$env:INSTALLER_ARTIFACT={self._ps_quote(artifact)}",
            "$env:INSTALLER_JSON='1'",
        )
        command = "; ".join(assignments) + (
            f"; Get-Content -Raw -LiteralPath {self._ps_quote(script)} | iex"
        )
        return subprocess.run(
            [
                _windows_powershell(), "-NoProfile", "-ExecutionPolicy", "Bypass",
                "-Command", command,
            ],
            capture_output=True,
            text=True,
            check=False,
        )

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_verify_install_noop_and_dry_run(self) -> None:
        """Validate before no-op and keep dry-run free of persistent state."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, checksum, state = self._bundle(root, artifact)
            dry_run = self._run(bundle, checksum, artifact, mode="dry-run")
            self.assertEqual(dry_run.returncode, 0, dry_run.stderr)
            self.assertFalse(state.exists())
            first = self._run(bundle, checksum, artifact, mode="install", smoke=True)
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertEqual(json.loads(first.stdout)["result"], "success")
            previous = state.read_bytes()
            second = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(json.loads(second.stdout)["result"], "unchanged")
            self.assertEqual(state.read_bytes(), previous)
            (next(bundle.glob("manifest-*.json"))).write_text("{}", encoding="utf-8")
            wrong_digest = self._run(bundle, checksum, artifact, mode="install")
            (next(bundle.glob("manifest-*.json"))).write_bytes(
                (root / "manifest-1.0.0.json").read_bytes()
            )
            self.assertNotEqual(wrong_digest.returncode, 0)
            self.assertEqual(state.read_bytes(), previous)
            artifact.write_bytes(b"wrong")
            wrong_artifact = self._run(bundle, checksum, artifact, mode="install")
            self.assertNotEqual(wrong_artifact.returncode, 0)
            self.assertEqual(state.read_bytes(), previous)

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_online_uses_only_manifest_fixed_url(self) -> None:
        """Fetch the artifact from the manifest's fixed Release URL."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, _checksum, state = self._bundle(root, artifact)
            fixed_url = json.loads((next(bundle.glob("manifest-*.json"))).read_text())[
                "artifact"
            ]["url"]
            target_platform_id = json.loads(
                next(bundle.glob("manifest-*.json")).read_text()
            )["targetPlatformId"]
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            fake_curl = fake_bin / "curl"
            fake_curl.write_text(
                "#!/bin/sh\n"
                "out=''\n"
                "while [ $# -gt 0 ]; do\n"
                '  if [ "$1" = --output ]; then\n'
                "    out=$2; shift 2\n"
                "  else url=$1; shift; fi\n"
                "done\n"
                'if [ "$url" = "$MANIFEST_URL" ]; then '
                'cp "$FAKE_MANIFEST" "$out"; exit; fi\n'
                '[ "$url" = "$EXPECTED_URL" ] || exit 7\n'
                'cp "$FAKE_ARTIFACT" "$out"\n',
                encoding="utf-8",
            )
            fake_curl.chmod(0o755)
            env = dict(
                os.environ,
                PATH=f"{fake_bin}:{os.environ['PATH']}",
                FAKE_ARTIFACT=str(artifact),
                FAKE_MANIFEST=str(next(bundle.glob("manifest-*.json"))),
                MANIFEST_URL=(
                    "https://github.com/example-org/example-app/releases/download/"
                    f"v1.0.0/manifest-{target_platform_id}.json"
                ),
                EXPECTED_URL=fixed_url,
            )
            completed = subprocess.run(
                ["bash", str(bundle / "installer.sh")],
                capture_output=True,
                text=True,
                check=False,
                env=env,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual(completed.stdout, "installed 1.0.0\n")
            self.assertTrue(state.exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rejects_broad_managed_root_before_writes(self) -> None:
        """Keep the runtime breadth check even if assembly is bypassed."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, checksum, _ = self._bundle(root, artifact)
            installed_script = bundle / "installer.sh"
            script = installed_script.read_text(encoding="utf-8")
            rewritten = re.sub(
                r"MANAGED_ROOT=\S+", "MANAGED_ROOT='/etc'", script, count=1
            )
            self.assertNotEqual(rewritten, script)
            installed_script.write_text(rewritten, encoding="utf-8")

            completed = self._run(bundle, checksum, artifact, mode="dry-run")

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("managed root is too broad", completed.stderr)

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_per_user_profile_creates_launcher(self) -> None:
        """Expand home-relative paths and link the launcher to the release."""
        target = "macos-arm64" if sys.platform == "darwin" else "linux-x86_64"
        if target == "macos-arm64":
            base = "~/Library/Application Support/example-vendor/example-app/standalone"
        else:
            base = "~/.local/share/example-vendor/example-app/standalone"
        with _temporary_directory() as temporary_root:
            root = Path(temporary_root).resolve()
            home = root / "home"
            home.mkdir()
            artifact = self._artifact(root)
            manifest = json.loads(TEMPLATE.read_text(encoding="utf-8"))
            manifest["releaseVersion"] = "1.0.0"
            manifest["targetPlatformId"] = target
            manifest["source"] = {
                "kind": "github-release",
                "owner": "example-org",
                "repository": "example-app",
                "fixedReference": "v1.0.0",
            }
            manifest["artifact"] = {
                "url": (
                    "https://github.com/example-org/example-app/releases/download/"
                    f"v1.0.0/{artifact.name}"
                ),
                "fileName": artifact.name,
                "checksum": f"sha256:{_sha(artifact)}",
            }
            manifest["placement"] = {
                "profile": "per-user-cli",
                "channel": "standalone",
                "managedRoot": base,
                "releasePath": f"{base}/releases/1.0.0",
                "currentLink": f"{base}/current",
            }
            manifest["activation"] = {
                "strategy": "active-pointer",
                "launcherPath": "~/.local/bin/example-app",
            }
            manifest["concurrency"] = {"lockPath": f"{base}/install.lock"}
            manifest["state"] = {"installStatePath": f"{base}/state/install.state"}
            manifest["compatibility"] = {"requiredInstallerVersion": "2"}
            manifest["provenance"] = {
                "sourceTag": "v1.0.0",
                "sourceCommit": REVISION,
                "ciRunId": "assembly-1",
            }
            manifest_path = root / "manifest.json"
            manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
            output = root / "output"
            built = subprocess.run(
                [
                    sys.executable,
                    str(BUILDER),
                    "assemble",
                    "--source-dir",
                    str(SOURCE),
                    "--manifest",
                    str(manifest_path),
                    "--output-dir",
                    str(output),
                    "--asset-name",
                    "installer.sh",
                    "--source-revision",
                    REVISION,
                    "--assembly-id",
                    "assembly-1",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(built.returncode, 0, built.stderr)
            environment = os.environ.copy()
            environment["HOME"] = str(home)
            completed = subprocess.run(
                [
                    "bash",
                    str(output / "installer.sh"),
                    "--mode",
                    "install",
                    "--source",
                    "offline",
                    "--manifest",
                    str(output / f"manifest-{target}.json"),
                    "--artifact",
                    str(artifact),
                ],
                capture_output=True,
                text=True,
                check=False,
                env=environment,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            launcher = home / ".local/bin/example-app"
            release_root = home / base[2:]
            self.assertTrue(launcher.is_symlink())
            self.assertTrue(launcher.resolve().is_relative_to(release_root.resolve()))

            launcher.unlink()
            command = [
                "bash",
                str(output / "installer.sh"),
                "--mode",
                "install",
                "--source",
                "offline",
                "--manifest",
                str(output / f"manifest-{target}.json"),
                "--artifact",
                str(artifact),
            ]
            failed = subprocess.run(
                command,
                capture_output=True,
                text=True,
                check=False,
                env=environment,
            )
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("use upgrade or repair", failed.stderr)
            command[command.index("install")] = "repair"
            repaired = subprocess.run(
                command,
                capture_output=True,
                text=True,
                check=False,
                env=environment,
            )
            self.assertEqual(repaired.returncode, 0, repaired.stderr)
            self.assertTrue(launcher.is_symlink())
            self.assertTrue(launcher.resolve().is_relative_to(release_root.resolve()))

            state_file = release_root / "state/install.state"
            state_text = state_file.read_text(encoding="utf-8")
            state_file.write_text(
                state_text.replace(
                    f"launcherPath={launcher}", "launcherPath=/tmp/other-launcher"
                ),
                encoding="utf-8",
            )
            for mode in ("install", "repair"):
                with self.subTest(mode=mode):
                    mismatch = subprocess.run(
                        [
                            "bash",
                            str(output / "installer.sh"),
                            "--mode",
                            mode,
                            "--source",
                            "offline",
                            "--manifest",
                            str(output / f"manifest-{target}.json"),
                            "--artifact",
                            str(artifact),
                        ],
                        capture_output=True,
                        text=True,
                        check=False,
                        env=environment,
                    )
                    self.assertNotEqual(mismatch.returncode, 0)
                    self.assertIn(
                        f"not installer-managed: {launcher} -> {release_root}/current/tool\n",
                        mismatch.stderr,
                    )
            self.assertTrue(launcher.is_symlink())
            self.assertEqual(os.readlink(launcher), f"{release_root}/current/tool")
            self.assertIn(
                "launcherPath=/tmp/other-launcher",
                state_file.read_text(encoding="utf-8"),
            )

    def _per_user_bundle(
        self, root: Path, *, launcher_path: str, payload: bytes | None = None
    ) -> tuple[Path, Path, str]:
        """Assemble a per-user starter bundle with an explicit launcher path."""
        target = "macos-arm64" if sys.platform == "darwin" else "linux-x86_64"
        base = (
            "~/Library/Application Support/example-vendor/example-app/standalone"
            if target == "macos-arm64"
            else "~/.local/share/example-vendor/example-app/standalone"
        )
        artifact = root / "example-app.tar.gz"
        if payload is None:
            payload = b'#!/bin/sh\n[ "$1" = --help ]\n'
        with tarfile.open(artifact, "w:gz") as archive:
            info = tarfile.TarInfo("example-app")
            info.mode = 0o755
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
        manifest = json.loads(TEMPLATE.read_text(encoding="utf-8"))
        manifest["releaseVersion"] = "1.0.0"
        manifest["targetPlatformId"] = target
        manifest["source"] = {
            "kind": "github-release",
            "owner": "example-org",
            "repository": "example-app",
            "fixedReference": "v1.0.0",
        }
        manifest["artifact"] = {
            "url": (
                "https://github.com/example-org/example-app/releases/download/"
                f"v1.0.0/{artifact.name}"
            ),
            "fileName": artifact.name,
            "checksum": f"sha256:{_sha(artifact)}",
        }
        manifest["placement"] = {
            "profile": "per-user-cli",
            "channel": "standalone",
            "managedRoot": base,
            "releasePath": f"{base}/releases/1.0.0",
            "currentLink": f"{base}/current",
        }
        manifest["activation"] = {
            "strategy": "active-pointer",
            "launcherPath": launcher_path,
        }
        manifest["concurrency"] = {"lockPath": f"{base}/install.lock"}
        manifest["state"] = {"installStatePath": f"{base}/state/install.state"}
        manifest["compatibility"] = {"requiredInstallerVersion": "2"}
        manifest["provenance"] = {
            "sourceTag": "v1.0.0",
            "sourceCommit": REVISION,
            "ciRunId": "assembly-1",
        }
        manifest_path = root / "manifest.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        output = root / "output"
        built = subprocess.run(
            [
                sys.executable,
                str(BUILDER),
                "assemble",
                "--source-dir",
                str(SOURCE),
                "--manifest",
                str(manifest_path),
                "--output-dir",
                str(output),
                "--asset-name",
                "installer.sh",
                "--source-revision",
                REVISION,
                "--assembly-id",
                "assembly-1",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(built.returncode, 0, built.stderr)
        return output, artifact, target

    def _run_per_user(
        self,
        home: Path,
        output: Path,
        artifact: Path,
        target: str,
        *,
        mode: str = "install",
        smoke: bool = False,
        search_path: str | None = None,
        json_output: bool = False,
        extra_env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        environment = os.environ.copy()
        environment["HOME"] = str(home)
        environment.update(extra_env or {})
        if search_path is not None:
            environment["PATH"] = search_path
        return subprocess.run(
            [
                "bash",
                str(output / "installer.sh"),
                "--mode",
                mode,
                "--source",
                "offline",
                "--manifest",
                str(output / f"manifest-{target}.json"),
                "--artifact",
                str(artifact),
                *(["--smoke-help"] if smoke else []),
                *(["--json"] if json_output else []),
            ],
            capture_output=True,
            text=True,
            check=False,
            env=environment,
        )

    def _per_user_windows_bundle(
        self, root: Path, *, version: str = "1.0.0", system_wide: bool = False
    ) -> tuple[Path, Path]:
        """Assemble a per-user Windows bundle with a %LOCALAPPDATA% launcher."""
        base = "%LOCALAPPDATA%\\example-vendor\\example-app\\standalone"
        artifact = root / f"example-app-{version}.zip"
        with zipfile.ZipFile(artifact, "w") as archive:
            archive.writestr("example-app.exe", f"binary {version}".encode())
        manifest = json.loads(TEMPLATE.read_text(encoding="utf-8"))
        manifest["releaseVersion"] = version
        manifest["targetPlatformId"] = "windows-x86_64"
        manifest["source"] = {
            "kind": "github-release",
            "owner": "example-org",
            "repository": "example-app",
            "fixedReference": f"v{version}",
        }
        manifest["artifact"] = {
            "url": (
                "https://github.com/example-org/example-app/releases/download/"
                f"v{version}/{artifact.name}"
            ),
            "fileName": artifact.name,
            "checksum": f"sha256:{_sha(artifact)}",
        }
        manifest["placement"] = {
            "profile": "per-user-cli",
            "channel": "standalone",
            "managedRoot": base,
            "releasePath": f"{base}\\releases\\{version}",
            "currentLink": f"{base}\\current",
        }
        manifest["activation"] = {
            "strategy": "active-pointer",
            "launcherPath": (
                "%LOCALAPPDATA%\\Programs\\example-vendor\\example-app"
                "\\bin\\example-app.exe"
            ),
        }
        manifest["concurrency"] = {"lockPath": f"{base}\\install.lock"}
        manifest["state"] = {"installStatePath": f"{base}\\state\\install.state"}
        manifest["compatibility"] = {"requiredInstallerVersion": "2"}
        manifest["provenance"] = {
            "sourceTag": f"v{version}",
            "sourceCommit": REVISION,
            "ciRunId": "assembly-1",
        }
        if system_wide:
            base = str(root / "managed/example-app")
            manifest["placement"].update(
                profile="system-wide",
                managedRoot=base,
                releasePath=str(Path(base) / "releases" / version),
                currentLink=str(Path(base) / "current"),
            )
            manifest["concurrency"]["lockPath"] = str(Path(base) / "install.lock")
            manifest["state"]["installStatePath"] = str(
                Path(base) / "state/install.state"
            )
            manifest["activation"]["launcherPath"] = str(
                root / "Program Files/example-app.exe"
            )
        manifest_path = root / "manifest.json"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        output = root / "output"
        built = subprocess.run(
            [
                sys.executable,
                str(BUILDER),
                "assemble",
                "--source-dir",
                str(SOURCE),
                "--manifest",
                str(manifest_path),
                "--output-dir",
                str(output),
                "--asset-name",
                "installer.ps1",
                "--source-revision",
                REVISION,
                "--assembly-id",
                "assembly-1",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(built.returncode, 0, built.stderr)
        return output, artifact

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rejects_launcher_parent_traversal(self) -> None:
        """Reject empty and relative launcher components if assembly is bypassed."""
        with _temporary_directory() as temporary_root:
            root = Path(temporary_root).resolve()
            home = root / "home"
            home.mkdir()
            output, artifact, target = self._per_user_bundle(
                root, launcher_path="~/.local/bin/example-app"
            )
            script_path = output / "installer.sh"
            script = script_path.read_text(encoding="utf-8")
            rewritten = re.sub(
                r"LAUNCHER_PATH=\S+",
                "LAUNCHER_PATH='~/.local/bin/../../../tmp/evil'",
                script,
                count=1,
            )
            self.assertNotEqual(rewritten, script)
            script_path.write_text(rewritten, encoding="utf-8")

            completed = self._run_per_user(home, output, artifact, target)

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("launcher path must not contain", completed.stderr)
            self.assertFalse((root / "tmp/evil").exists())
            self.assertFalse((home / ".local/bin/evil").exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rejects_launcher_parent_symlink_without_changes(self) -> None:
        """Reject redirected launcher parents before touching managed paths."""
        for mode in ("install", "dry-run"):
            with self.subTest(mode=mode), _temporary_directory() as temp:
                root = Path(temp).resolve()
                home = root / "home"
                (home / ".local").mkdir(parents=True)
                outside = root / "outside"
                outside.mkdir()
                (home / ".local/bin").symlink_to(outside, target_is_directory=True)
                output, artifact, target = self._per_user_bundle(
                    root, launcher_path="~/.local/bin/example-app"
                )
                completed = self._run_per_user(
                    home, output, artifact, target, mode=mode
                )
                self.assertNotEqual(completed.returncode, 0)
                self.assertIn("symlink path component", completed.stderr)
                self.assertEqual(list(outside.iterdir()), [])
                self.assertFalse((home / ".local/lib").exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rechecks_launcher_parent_after_preflight(self) -> None:
        """Detect a parent redirected during smoke before activation."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            home = root / "home"
            outside = home / "outside"
            outside.mkdir(parents=True)
            output, artifact, target = self._per_user_bundle(
                root,
                launcher_path="~/.local/bin/example-app",
                payload=(
                    b'#!/bin/sh\nmkdir -p "$HOME/.local"\n'
                    b'ln -s "$HOME/outside" "$HOME/.local/bin"\nexit 0\n'
                ),
            )
            completed = self._run_per_user(home, output, artifact, target, smoke=True)
            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("symlink path component", completed.stderr)
            managed = home / (
                "Library/Application Support/example-vendor/example-app/standalone"
                if target == "macos-arm64"
                else ".local/share/example-vendor/example-app/standalone"
            )
            self.assertFalse((managed / "current").is_symlink())
            self.assertFalse((managed / "releases/1.0.0").exists())
            self.assertFalse((managed / "state/install.state").exists())
            self.assertEqual(list(outside.iterdir()), [])

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_dry_run_rejects_existing_unsafe_state_without_changes(self) -> None:
        """Reject collisions and corrupt state while preserving existing paths."""
        for case in ("launcher-file", "launcher-symlink", "state", "pointer"):
            with self.subTest(case=case), _temporary_directory() as temp:
                root = Path(temp).resolve()
                home = root / "home"
                home.mkdir()
                output, artifact, target = self._per_user_bundle(
                    root, launcher_path="~/.local/bin/example-app"
                )
                managed = home / (
                    "Library/Application Support/example-vendor/example-app/standalone"
                    if target == "macos-arm64"
                    else ".local/share/example-vendor/example-app/standalone"
                )
                if case.startswith("launcher"):
                    path = home / ".local/bin/example-app"
                    path.parent.mkdir(parents=True)
                    if case == "launcher-file":
                        path.write_bytes(b"user file")
                    else:
                        path.symlink_to(root / "missing-user-target")
                else:
                    path = managed / (
                        "state/install.state" if case == "state" else "current"
                    )
                    path.parent.mkdir(parents=True)
                    path.write_bytes(b"invalid state")
                before = os.readlink(path) if path.is_symlink() else path.read_bytes()
                completed = self._run_per_user(
                    home, output, artifact, target, mode="dry-run"
                )
                self.assertNotEqual(completed.returncode, 0)
                after = os.readlink(path) if path.is_symlink() else path.read_bytes()
                self.assertEqual(after, before)
                self.assertFalse((managed / "releases").exists())
                self.assertFalse((managed / "install.lock").exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_dry_run_accepts_managed_launcher_without_changes(self) -> None:
        """Keep a valid managed installation unchanged during dry-run."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            home = root / "home"
            home.mkdir()
            output, artifact, target = self._per_user_bundle(
                root, launcher_path="~/.local/bin/example-app"
            )
            installed = self._run_per_user(home, output, artifact, target)
            self.assertEqual(installed.returncode, 0, installed.stderr)
            managed = home / (
                "Library/Application Support/example-vendor/example-app/standalone"
                if target == "macos-arm64"
                else ".local/share/example-vendor/example-app/standalone"
            )
            state = managed / "state/install.state"
            before = state.read_bytes()
            completed = self._run_per_user(
                home, output, artifact, target, mode="dry-run"
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertIn("verified", completed.stdout)
            self.assertEqual(state.read_bytes(), before)
            self.assertTrue((home / ".local/bin/example-app").is_symlink())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_reports_command_resolution_after_install_and_noop(self) -> None:
        """Report another or missing PATH resolution without failing, never on dry-run."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            home = root / "home"
            home.mkdir()
            output, artifact, target = self._per_user_bundle(
                root, launcher_path="~/.local/bin/example-app"
            )
            directory = home / ".local/bin"
            launcher = directory / "example-app"
            other = root / "other"
            other.mkdir()
            (other / "example-app").write_text("#!/bin/sh\n", encoding="utf-8")
            (other / "example-app").chmod(0o755)
            plain = root / "plain"
            plain.mkdir()
            (plain / "example-app").write_text("not executable", encoding="utf-8")
            alias = root / "alias"
            alias.symlink_to(directory)
            system = os.environ["PATH"].split(os.pathsep)
            missing = (
                "installer notice: example-app was not found on PATH; "
                f"installed launcher is {launcher}\n"
            )
            shadowed = (
                f"installer notice: example-app on PATH resolves to {other}/example-app; "
                f"installed launcher is {launcher}\n"
            )
            for index, (entries, expected) in enumerate((
                ([], missing),
                ([directory], ""),
                ([f"{directory}/"], ""),
                ([alias], ""),
                ([plain, directory], ""),
                ([directory, other], ""),
                ([other, directory], shadowed),
                ([other], shadowed),
            )):
                # Each PATH state starts from an empty home so install and no-op both run it.
                shutil.rmtree(home)
                home.mkdir()
                search_path = os.pathsep.join([*map(str, entries), *system])
                for mode, result, notice in (
                    ("dry-run", "dry-run", ""),
                    ("install", "success", expected),
                    ("install", "unchanged", expected),
                ):
                    with self.subTest(case=index, result=result):
                        completed = self._run_per_user(
                            home, output, artifact, target, mode=mode,
                            search_path=search_path, json_output=True,
                        )
                        self.assertEqual(completed.returncode, 0, completed.stderr)
                        self.assertEqual(completed.stderr, notice)
                        self.assertEqual(json.loads(completed.stdout)["result"], result)

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rejects_unmanaged_launcher_symlink(self) -> None:
        """Keep an existing non-managed launcher symlink unchanged."""
        with _temporary_directory() as temporary_root:
            root = Path(temporary_root).resolve()
            home = root / "home"
            home.mkdir()
            output, artifact, target = self._per_user_bundle(
                root, launcher_path="~/.local/bin/example-app"
            )
            launcher = home / ".local/bin/example-app"
            launcher.parent.mkdir(parents=True)
            user_target = root / "user-target"
            user_target.write_text("user data", encoding="utf-8")
            launcher.symlink_to(user_target)

            completed = self._run_per_user(home, output, artifact, target)

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn(
                f"not installer-managed: {launcher} -> {user_target}\n",
                completed.stderr,
            )
            self.assertTrue(launcher.is_symlink())
            self.assertEqual(os.readlink(launcher), str(user_target))
            self.assertEqual(user_target.read_text(encoding="utf-8"), "user data")
            state = (
                home
                / ".local/share/example-vendor/example-app/standalone"
                / "state/install.state"
            )
            self.assertFalse(state.exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rejects_unmanaged_launcher_file_with_path(self) -> None:
        """Name an existing regular file at the launcher path and keep it."""
        with _temporary_directory() as temporary_root:
            root = Path(temporary_root).resolve()
            home = root / "home"
            home.mkdir()
            output, artifact, target = self._per_user_bundle(
                root, launcher_path="~/.local/bin/example-app"
            )
            launcher = home / ".local/bin/example-app"
            launcher.parent.mkdir(parents=True)
            launcher.write_text("user data", encoding="utf-8")

            completed = self._run_per_user(home, output, artifact, target)

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn(f"not installer-managed: {launcher}\n", completed.stderr)
            self.assertEqual(launcher.read_text(encoding="utf-8"), "user data")

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rejects_launcher_link_differing_by_trailing_newline(self) -> None:
        """Compare the launcher link target exactly, including a trailing newline."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            home = root / "home"
            home.mkdir()
            output, artifact, target = self._per_user_bundle(
                root, launcher_path="~/.local/bin/example-app"
            )
            first = self._run_per_user(home, output, artifact, target)
            self.assertEqual(first.returncode, 0, first.stderr)
            launcher = home / ".local/bin/example-app"
            other_target = os.readlink(launcher) + "\n"
            launcher.unlink()
            launcher.symlink_to(other_target)

            completed = self._run_per_user(home, output, artifact, target, mode="repair")

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn(
                f"not installer-managed: {launcher} -> {other_target}\n",
                completed.stderr,
            )
            self.assertEqual(os.readlink(launcher), other_target)

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_rollback_keeps_launcher_replaced_after_placement(self) -> None:
        """Leave a launcher replaced after placement and report its restore."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            home = root / "home"
            home.mkdir()
            output, artifact, target = self._per_user_bundle(
                root, launcher_path="~/.local/bin/example-app"
            )
            launcher = home / ".local/bin/example-app"
            managed = home / (
                "Library/Application Support/example-vendor/example-app/standalone"
                if target == "macos-arm64"
                else ".local/share/example-vendor/example-app/standalone"
            )
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            # The state write fails after another process replaced the launcher.
            fake_mv = fake_bin / "mv"
            fake_mv.write_text(
                "#!/bin/sh\n"
                'for arg do\n'
                '  if [ "$arg" = "$RACE_STATE" ]; then\n'
                '    /bin/rm -f "$RACE_LAUNCHER"\n'
                "    printf 'user data' > \"$RACE_LAUNCHER\"\n"
                "    exit 1\n"
                "  fi\n"
                "done\n"
                'exec /bin/mv "$@"\n',
                encoding="utf-8",
            )
            fake_mv.chmod(0o755)

            completed = self._run_per_user(
                home, output, artifact, target,
                search_path=f"{fake_bin}:{os.environ['PATH']}",
                extra_env={
                    "RACE_STATE": str(managed / "state/install.state"),
                    "RACE_LAUNCHER": str(launcher),
                },
            )

            self.assertEqual(completed.returncode, 2, completed.stderr)
            self.assertIn("install state write failed", completed.stderr)
            self.assertIn("rollback failed (launcher)", completed.stderr)
            self.assertFalse(launcher.is_symlink())
            self.assertEqual(launcher.read_text(encoding="utf-8"), "user data")
            self.assertFalse((managed / "state/install.state").exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_keeps_launcher_written_after_preflight(self) -> None:
        """Keep a user file that appears at the launcher path after preflight."""
        for installed in (False, True):
            with self.subTest(installed=installed), _temporary_directory() as temp:
                root = Path(temp).resolve()
                home = root / "home"
                home.mkdir()
                output, artifact, target = self._per_user_bundle(
                    root, launcher_path="~/.local/bin/example-app"
                )
                launcher = home / ".local/bin/example-app"
                managed = home / (
                    "Library/Application Support/example-vendor/example-app/standalone"
                    if target == "macos-arm64"
                    else ".local/share/example-vendor/example-app/standalone"
                )
                mode = "install"
                if installed:
                    first = self._run_per_user(home, output, artifact, target)
                    self.assertEqual(first.returncode, 0, first.stderr)
                    # A damaged release makes repair reach launcher placement.
                    (managed / "releases/1.0.0/example-app").write_bytes(b"damaged")
                    mode = "repair"
                previous_state = (
                    (managed / "state/install.state").read_bytes() if installed else None
                )
                fake_bin = root / "fake-bin"
                fake_bin.mkdir()
                # The installer creates the launcher directory right before placement.
                fake_mkdir = fake_bin / "mkdir"
                fake_mkdir.write_text(
                    "#!/bin/sh\n"
                    '/bin/mkdir "$@" || exit $?\n'
                    'if [ "$1" = -p ] && [ "$2" = "$RACE_DIR" ]; then\n'
                    '  /bin/rm -f "$RACE_LAUNCHER"\n'
                    "  printf 'user data' > \"$RACE_LAUNCHER\"\n"
                    "fi\n",
                    encoding="utf-8",
                )
                fake_mkdir.chmod(0o755)
                completed = self._run_per_user(
                    home, output, artifact, target, mode=mode,
                    search_path=f"{fake_bin}:{os.environ['PATH']}",
                    extra_env={
                        "RACE_DIR": str(launcher.parent),
                        "RACE_LAUNCHER": str(launcher),
                    },
                )

                self.assertNotEqual(completed.returncode, 0)
                self.assertIn(f"not installer-managed: {launcher}\n", completed.stderr)
                self.assertFalse(launcher.is_symlink())
                self.assertEqual(launcher.read_text(encoding="utf-8"), "user data")
                if installed:
                    self.assertEqual(
                        (managed / "state/install.state").read_bytes(), previous_state
                    )
                else:
                    self.assertFalse((managed / "state/install.state").exists())
                    self.assertFalse((managed / "current").is_symlink())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_single_file_default_rejects_bad_manifest_and_cleans_work(
        self,
    ) -> None:
        """Remove temporary downloads when the fetched manifest is invalid."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, _, state = self._bundle(root, artifact)
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            fake_curl = fake_bin / "curl"
            fake_curl.write_text(
                "#!/bin/sh\n"
                "out=''\n"
                "while [ $# -gt 0 ]; do\n"
                '  if [ "$1" = --output ]; then '
                "out=$2; shift 2; else url=$1; shift; fi\n"
                "done\n"
                'printf "%s\\n" "$url" >> "$FETCH_LOG"\n'
                'printf "wrong" > "$out"\n',
                encoding="utf-8",
            )
            fake_curl.chmod(0o755)
            temp_work = root / "work"
            temp_work.mkdir()
            fetch_log = root / "fetch.log"
            env = dict(
                os.environ,
                PATH=f"{fake_bin}:{os.environ['PATH']}",
                TMPDIR=str(temp_work),
                FETCH_LOG=str(fetch_log),
            )
            result = subprocess.run(
                ["bash", str(bundle / "installer.sh")],
                capture_output=True,
                text=True,
                check=False,
                env=env,
            )
            self.assertEqual(result.returncode, 2)
            self.assertIn("manifest checksum mismatch", result.stderr)
            self.assertEqual(len(fetch_log.read_text(encoding="utf-8").splitlines()), 1)
            self.assertEqual(list(temp_work.iterdir()), [])
            self.assertFalse(state.exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_state_write_failure_restores_pointer_and_state(self) -> None:
        """Restore activation and state, and name a restore step that fails."""
        for restore_fails in (False, True):
            with self.subTest(restore_fails=restore_fails), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                artifact = self._artifact(root)
                bundle, checksum, state = self._bundle(root, artifact)
                first = self._run(bundle, checksum, artifact, mode="install")
                self.assertEqual(first.returncode, 0, first.stderr)
                pointer = state.parent.parent / "current"
                previous_pointer = pointer.resolve()
                previous_state = state.read_bytes()
                second_artifact = root / "tool-2.tar.gz"
                shutil.copy2(artifact, second_artifact)
                second_bundle, second_checksum, _ = self._bundle(
                    root, second_artifact, version="2.0.0"
                )
                fake_bin = root / "fake-bin"
                fake_bin.mkdir()
                fake_mv = fake_bin / "mv"
                # Optionally also refuse the pointer restore during rollback.
                restore_rule = (
                    'case "$*" in *restore-pointer*) exit 1 ;; esac\n'
                    if restore_fails else ""
                )
                fake_mv.write_text(
                    "#!/bin/sh\n"
                    f'for arg do [ "$arg" = "{state}" ] && exit 1; done\n'
                    f"{restore_rule}"
                    'exec /bin/mv "$@"\n',
                    encoding="utf-8",
                )
                fake_mv.chmod(0o755)
                env = dict(os.environ, PATH=f"{fake_bin}:{os.environ['PATH']}")
                failed = self._run(
                    second_bundle, second_checksum, second_artifact, mode="upgrade",
                    env=env,
                )
                self.assertEqual(failed.returncode, 2, failed.stderr)
                self.assertIn("install state write failed", failed.stderr)
                self.assertEqual(state.read_bytes(), previous_state)
                if restore_fails:
                    self.assertIn("rollback failed (pointer)", failed.stderr)
                    # A failed restore must not stop the remaining rollback and cleanup.
                    self.assertFalse((state.parent.parent / "releases/2.0.0").exists())
                    self.assertFalse((state.parent.parent / "install.lock").exists())
                    continue
                self.assertNotIn("rollback failed", failed.stderr)
                self.assertEqual(pointer.resolve(), previous_pointer)
                self.assertFalse((state.parent.parent / "releases/2.0.0").exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_repair_requires_installed_state(self) -> None:
        """Reject repair when no release is installed."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            first_root = root / "first"
            first_root.mkdir()
            first_artifact = self._artifact(first_root)
            first_bundle, first_checksum, state = self._bundle(
                first_root, first_artifact, managed_root=managed
            )
            absent = self._run(
                first_bundle, first_checksum, first_artifact, mode="repair"
            )
            self.assertNotEqual(absent.returncode, 0)
            self.assertFalse(state.exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_repair_rejects_same_version_checksum_change(self) -> None:
        """Reject a different artifact under the installed release version."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            first_root = root / "first"
            first_root.mkdir()
            first_artifact = self._artifact(first_root)
            first_bundle, first_checksum, state = self._bundle(
                first_root, first_artifact, managed_root=managed
            )
            installed = self._run(
                first_bundle, first_checksum, first_artifact, mode="install"
            )
            self.assertEqual(installed.returncode, 0, installed.stderr)
            previous_state = state.read_bytes()
            release_binary = managed / "releases/1.0.0/tool"
            release_binary.write_bytes(b"damaged")
            second_root = root / "second"
            second_root.mkdir()
            second_artifact = self._artifact(second_root, name="newtool")
            second_bundle, second_checksum, _ = self._bundle(
                second_root, second_artifact, managed_root=managed
            )
            mismatch = self._run(
                second_bundle, second_checksum, second_artifact, mode="repair"
            )
            self.assertNotEqual(mismatch.returncode, 0)
            self.assertEqual(state.read_bytes(), previous_state)
            self.assertEqual(release_binary.read_bytes(), b"damaged")

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_repair_preserves_existing_backup_name(self) -> None:
        """A colliding backup name must not absorb or delete existing files."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, checksum, state = self._bundle(root, artifact)
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            (state.parent.parent / "releases/1.0.0/tool").write_bytes(b"damaged")
            command = (
                'collision="$MANAGED/.previous-release.$$"; '
                'mkdir "$collision"; printf preserve > "$collision/sentinel"; '
                'printf "%s\\n" "$collision"; exec bash "$@"'
            )
            completed = subprocess.run(
                [
                    "bash",
                    "-c",
                    command,
                    "repair-test",
                    str(bundle / "installer.sh"),
                    "--manifest",
                    str(next(bundle.glob("manifest-*.json"))),
                    "--mode",
                    "repair",
                    "--source",
                    "offline",
                    "--artifact",
                    str(artifact),
                    "--json",
                ],
                capture_output=True,
                text=True,
                check=False,
                env=dict(os.environ, MANAGED=str(state.parent.parent)),
            )
            collision = Path(completed.stdout.splitlines()[0])
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual((collision / "sentinel").read_text(), "preserve")
            self.assertEqual(
                (state.parent.parent / "releases/1.0.0/tool").read_bytes(),
                b'#!/bin/sh\n[ "$1" = --help ]\n',
            )

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_repair_state_failure_restores_previous_release(self) -> None:
        """Keep the old release when repair cannot commit its state."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, checksum, state = self._bundle(root, artifact)
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            release_binary = state.parent.parent / "releases/1.0.0/tool"
            release_binary.write_bytes(b"damaged")
            previous_state = state.read_bytes()
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            fake_mv = fake_bin / "mv"
            fake_mv.write_text(
                "#!/bin/sh\n"
                f'for arg do [ "$arg" = "{state}" ] && exit 1; done\n'
                'exec /bin/mv "$@"\n',
                encoding="utf-8",
            )
            fake_mv.chmod(0o755)
            env = dict(os.environ, PATH=f"{fake_bin}:{os.environ['PATH']}")
            failed = self._run(bundle, checksum, artifact, mode="repair", env=env)
            self.assertNotEqual(failed.returncode, 0)
            self.assertEqual(state.read_bytes(), previous_state)
            self.assertEqual(release_binary.read_bytes(), b"damaged")

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_upgrade_rejects_same_version_checksum_change(self) -> None:
        """Reject a repacked artifact that reuses the installed version."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            first_root = root / "first"
            first_root.mkdir()
            first_artifact = self._artifact(first_root)
            first_bundle, first_checksum, state = self._bundle(
                first_root, first_artifact, managed_root=managed
            )
            installed = self._run(
                first_bundle, first_checksum, first_artifact, mode="install"
            )
            self.assertEqual(installed.returncode, 0, installed.stderr)
            previous_state = state.read_bytes()
            second_root = root / "second"
            second_root.mkdir()
            second_artifact = self._artifact(second_root, name="repacked")
            second_bundle, second_checksum, _ = self._bundle(
                second_root,
                second_artifact,
                managed_root=managed,
                release_path=managed / "releases" / "1.0.0-repack",
            )

            rejected = self._run(
                second_bundle, second_checksum, second_artifact, mode="upgrade"
            )

            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("same release version", rejected.stderr)
            self.assertEqual(state.read_bytes(), previous_state)
            self.assertFalse((managed / "releases/1.0.0-repack").exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_lock_conflict_skips_fetch(self) -> None:
        """Reject a concurrent run before any download starts."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            bundle_root = root / "bundle"
            bundle_root.mkdir()
            artifact = self._artifact(bundle_root)
            bundle, _, _ = self._bundle(bundle_root, artifact, managed_root=managed)
            (managed / "install.lock").mkdir(parents=True)
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            curl_log = root / "curl.log"
            fake_curl = fake_bin / "curl"
            fake_curl.write_text(
                "#!/bin/sh\nprintf 'call\\n' >> \"$CURL_LOG\"\nexit 7\n",
                encoding="utf-8",
            )
            fake_curl.chmod(0o755)
            env = dict(
                os.environ,
                PATH=f"{fake_bin}:{os.environ['PATH']}",
                CURL_LOG=str(curl_log),
            )

            completed = subprocess.run(
                ["bash", str(bundle / "installer.sh")],
                capture_output=True,
                text=True,
                check=False,
                env=env,
            )

            self.assertEqual(completed.returncode, 2, completed.stderr)
            self.assertIn(
                "another installation owns the runtime lock", completed.stderr
            )
            self.assertFalse(curl_log.exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_repair_keeps_release_until_staging_succeeds(self) -> None:
        """Keep the installed release in place while staging is unverified."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            bundle_root = root / "bundle"
            bundle_root.mkdir()
            artifact = self._artifact(bundle_root)
            bundle, checksum, _ = self._bundle(
                bundle_root, artifact, managed_root=managed
            )
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            release_binary = managed / "releases/1.0.0/tool"
            self.assertTrue(release_binary.is_file())
            release_binary.write_bytes(b"damaged")
            mv_log = root / "mv.log"
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            real_sha = shutil.which("sha256sum")
            delegate = (
                f'exec {real_sha} "$@"'
                if real_sha
                else f'exec {shutil.which("shasum")} -a 256 "$@"'
            )
            fake_sha = fake_bin / "sha256sum"
            fake_sha.write_text(
                "#!/bin/sh\n"
                "for argument do\n"
                "  case $argument in *'.staging.'*) exit 1 ;; esac\n"
                "done\n"
                f"{delegate}\n",
                encoding="utf-8",
            )
            fake_sha.chmod(0o755)
            fake_mv = fake_bin / "mv"
            fake_mv.write_text(
                "#!/bin/sh\n"
                f'printf "%s\\n" "$*" >> "{mv_log}"\n'
                f'exec {shutil.which("mv")} "$@"\n',
                encoding="utf-8",
            )
            fake_mv.chmod(0o755)
            env = dict(os.environ, PATH=f"{fake_bin}:{os.environ['PATH']}")

            failed = self._run(bundle, checksum, artifact, mode="repair", env=env)

            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("staged binary checksum mismatch", failed.stderr)
            self.assertFalse(
                mv_log.exists()
                and ".previous-release" in mv_log.read_text(encoding="utf-8")
            )
            self.assertEqual(release_binary.read_bytes(), b"damaged")

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_cleanup_failure_does_not_emit_success_result(self) -> None:
        """A failed lock release must suppress success and unchanged results."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            for installed in (False, True):
                with self.subTest(installed=installed):
                    case_root = root / ("unchanged" if installed else "success")
                    case_root.mkdir()
                    artifact = self._artifact(case_root)
                    bundle, checksum, _ = self._bundle(case_root, artifact)
                    if installed:
                        first = self._run(bundle, checksum, artifact, mode="install")
                        self.assertEqual(first.returncode, 0, first.stderr)
                    fake_bin = case_root / "fake-bin"
                    fake_bin.mkdir()
                    fake_rmdir = fake_bin / "rmdir"
                    fake_rmdir.write_text(
                        "#!/bin/sh\n"
                        '[ "$1" = "$EXPECTED_LOCK" ] && exit 1\n'
                        'exec /bin/rmdir "$@"\n',
                        encoding="utf-8",
                    )
                    fake_rmdir.chmod(0o755)
                    env = dict(
                        os.environ,
                        PATH=f"{fake_bin}:{os.environ['PATH']}",
                        EXPECTED_LOCK=str(case_root / "managed/install.lock"),
                    )
                    completed = self._run(
                        bundle, checksum, artifact, mode="install", env=env
                    )
                    self.assertNotEqual(completed.returncode, 0)
                    self.assertEqual(completed.stdout, "")
                    self.assertIn("rollback status=2", completed.stderr)
                    self.assertIn("cleanup failed (lock)", completed.stderr)
                    self.assertNotIn("rollback failed", completed.stderr)

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_temporary_work_cleanup_failure_does_not_emit_success_result(self) -> None:
        """A failed removal of the temporary work directory must suppress the result."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, checksum, _ = self._bundle(root, artifact)
            env = dict(
                os.environ,
                PATH=f"{fail_temporary_work_removal(root)}:{os.environ['PATH']}",
            )

            completed = self._run(bundle, checksum, artifact, mode="dry-run", env=env)

            self.assertEqual(completed.returncode, 2, completed.stderr)
            self.assertEqual(completed.stdout, "")
            self.assertIn("cleanup failed (temporary work)", completed.stderr)
            self.assertNotIn("rollback failed", completed.stderr)

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_repair_keeps_previous_release_when_new_release_remains(self) -> None:
        """Never move the previous release into a new release that could not be removed."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, checksum, state = self._bundle(root, artifact)
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            managed = state.parent.parent
            release = managed / "releases/1.0.0"
            (release / "tool").write_bytes(b"damaged")
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            for command, blocked in (("mv", state), ("rm", release)):
                fake = fake_bin / command
                fake.write_text(
                    "#!/bin/sh\n"
                    f'for arg do [ "$arg" = "{blocked}" ] && exit 1; done\n'
                    f'exec /bin/{command} "$@"\n',
                    encoding="utf-8",
                )
                fake.chmod(0o755)
            env = dict(os.environ, PATH=f"{fake_bin}:{os.environ['PATH']}")

            failed = self._run(bundle, checksum, artifact, mode="repair", env=env)

            self.assertEqual(failed.returncode, 2, failed.stderr)
            self.assertIn("rollback failed (new release)", failed.stderr)
            self.assertIn("rollback failed (previous release restore)", failed.stderr)
            self.assertEqual([path.name for path in release.iterdir()], ["tool"])
            kept = list(managed.glob(".previous-release.*/release/tool"))
            self.assertEqual([path.read_bytes() for path in kept], [b"damaged"])
            self.assertFalse((managed / "install.lock").exists())

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_previous_release_directory_cleanup_failure_is_not_rollback(self) -> None:
        """Report the unused previous-release directory as a cleanup failure."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            bundle_root = root / "bundle"
            bundle_root.mkdir()
            artifact = self._artifact(bundle_root)
            bundle, checksum, _ = self._bundle(
                bundle_root, artifact, managed_root=managed
            )
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            release_binary = managed / "releases/1.0.0/tool"
            release_binary.write_bytes(b"damaged")
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            # Staging fails after the previous-release directory is created and before the release moves.
            fake_tar = fake_bin / "tar"
            fake_tar.write_text(
                "#!/bin/sh\n"
                'for argument do case $argument in *.staging.*) exit 1 ;; esac; done\n'
                f'exec {shutil.which("tar")} "$@"\n',
                encoding="utf-8",
            )
            fake_tar.chmod(0o755)
            fake_rmdir = fake_bin / "rmdir"
            fake_rmdir.write_text(
                "#!/bin/sh\n"
                'case "$1" in *.previous-release.*) exit 1 ;; esac\n'
                'exec /bin/rmdir "$@"\n',
                encoding="utf-8",
            )
            fake_rmdir.chmod(0o755)
            env = dict(os.environ, PATH=f"{fake_bin}:{os.environ['PATH']}")

            failed = self._run(bundle, checksum, artifact, mode="repair", env=env)

            self.assertEqual(failed.returncode, 2, failed.stderr)
            self.assertEqual(failed.stdout, "")
            self.assertIn("staging failed", failed.stderr)
            self.assertIn("cleanup failed (previous release cleanup)", failed.stderr)
            self.assertNotIn("rollback failed", failed.stderr)
            self.assertEqual(release_binary.read_bytes(), b"damaged")

    @unittest.skipUnless(
        sys.platform == "darwin"
        and platform.machine() == "arm64"
        or sys.platform.startswith("linux")
        and platform.machine() == "x86_64",
        "native Unix runtime test requires a supported target",
    )
    def test_unix_allows_double_dots_inside_path_component(self) -> None:
        """A filename containing two dots is not parent traversal."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            artifact = self._artifact(root)
            bundle, checksum, state = self._bundle(
                root, artifact, managed_root=root / "my..app"
            )

            completed = self._run(bundle, checksum, artifact, mode="install")

            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertTrue(state.exists())

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_dry_run_install_and_noop(self) -> None:
        """Exercise mode transitions with a non-ASCII Windows placement path."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"binary")
            bundle, checksum, state = self._bundle(
                root, artifact, managed_root=root / "managed-工具"
            )
            for mode, result in (
                ("dry-run", "dry-run"),
                ("install", "success"),
                ("install", "unchanged"),
            ):
                completed = self._run(bundle, checksum, artifact, mode=mode)
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertEqual(json.loads(completed.stdout)["result"], result)
            self.assertTrue(state.exists())

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell iex runtime test requires Windows",
    )
    def test_windows_iex_pipeline_applies_environment_overrides(self) -> None:
        """Mirror the `irm ... | iex` delivery through in-memory execution."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"binary")
            bundle, _, state = self._bundle(root, artifact)

            dry_run = self._run_iex(bundle, artifact, mode="dry-run")
            self.assertEqual(dry_run.returncode, 0, dry_run.stderr)
            payload = json.loads(dry_run.stdout)
            self.assertEqual(payload["result"], "dry-run")
            self.assertEqual(payload["releaseVersion"], "1.0.0")
            self.assertFalse(state.exists())

            invalid = self._run_iex(bundle, artifact, mode="bogus")
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn("Mode", invalid.stderr)

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_online_downloads_do_not_require_html_parsing(self) -> None:
        """Fetch exact fixture bytes without IE parsing or interactive prompts."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            artifact = root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"binary")
            bundle, _, state = self._bundle(root, artifact)
            manifest = next(bundle.glob("manifest-*.json"))
            script = bundle / "installer.ps1"
            command = (
                "function Invoke-WebRequest { "
                "param([string]$Uri, [string]$OutFile, "
                "[int]$MaximumRedirection, [switch]$UseBasicParsing); "
                "if (-not $UseBasicParsing) { throw 'HTML parsing is forbidden' }; "
                "if ($Uri -eq $MANIFEST_URL) { "
                f"Copy-Item -LiteralPath {self._ps_quote(manifest)} -Destination $OutFile "
                "} elseif ($Uri -eq $ARTIFACT_URL) { "
                f"Copy-Item -LiteralPath {self._ps_quote(artifact)} -Destination $OutFile "
                "} else { throw 'unexpected fixture URL' } }; "
                "$env:INSTALLER_MODE='dry-run'; $env:INSTALLER_SOURCE='online'; "
                "$env:INSTALLER_JSON='1'; "
                f"Get-Content -Raw -LiteralPath {self._ps_quote(script)} | iex"
            )

            completed = subprocess.run(
                [
                    _windows_powershell(), "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-Command", command,
                ],
                capture_output=True,
                text=True,
                check=False,
            )

            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual(json.loads(completed.stdout)["result"], "dry-run")
            self.assertFalse(state.exists())

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_rejects_broad_managed_root_before_writes(self) -> None:
        """Keep the runtime breadth check even if assembly is bypassed."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"binary")
            bundle, checksum, _ = self._bundle(root, artifact)
            installed_script = bundle / "installer.ps1"
            original = installed_script.read_text(encoding="utf-8")

            for managed_root in (
                "C:\\Windows",
                "\\\\server\\share",
                "\\\\server\\Users\\me",
            ):
                with self.subTest(managed_root=managed_root):
                    rewritten = re.sub(
                        r"\$MANAGED_ROOT = \S+",
                        lambda _match, value=managed_root: (
                            f"$MANAGED_ROOT = '{value}'"
                        ),
                        original,
                        count=1,
                    )
                    self.assertNotEqual(rewritten, original)
                    installed_script.write_text(rewritten, encoding="utf-8")

                    completed = self._run(bundle, checksum, artifact, mode="dry-run")

                    self.assertNotEqual(completed.returncode, 0)
                    self.assertTrue(
                        any(
                            message in completed.stderr
                            for message in (
                                "managed root is too broad",
                                "invalid managed root",
                                "path escapes managed root",
                            )
                        ),
                        completed.stderr,
                    )

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_repair_requires_matching_installed_state(self) -> None:
        """Repair needs the installed release and its original checksums."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            first_root = root / "first"
            first_root.mkdir()
            first_artifact = first_root / "tool.zip"
            with zipfile.ZipFile(first_artifact, "w") as archive:
                archive.writestr("tool.exe", b"original")
            first_bundle, first_checksum, state = self._bundle(
                first_root, first_artifact, managed_root=managed
            )
            absent = self._run(
                first_bundle, first_checksum, first_artifact, mode="repair"
            )
            self.assertNotEqual(absent.returncode, 0)
            self.assertFalse(state.exists())

            installed = self._run(
                first_bundle, first_checksum, first_artifact, mode="install"
            )
            self.assertEqual(installed.returncode, 0, installed.stderr)
            previous_state = state.read_bytes()
            release_binary = managed / "releases/1.0.0/tool.exe"
            release_binary.write_bytes(b"damaged")
            second_root = root / "second"
            second_root.mkdir()
            second_artifact = second_root / "tool.zip"
            with zipfile.ZipFile(second_artifact, "w") as archive:
                archive.writestr("tool.exe", b"different")
            second_bundle, second_checksum, _ = self._bundle(
                second_root, second_artifact, managed_root=managed
            )
            mismatch = self._run(
                second_bundle, second_checksum, second_artifact, mode="repair"
            )
            self.assertNotEqual(mismatch.returncode, 0)
            self.assertEqual(state.read_bytes(), previous_state)
            self.assertEqual(release_binary.read_bytes(), b"damaged")

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_upgrade_rejects_same_version_checksum_change(self) -> None:
        """Reject a repacked artifact that reuses the installed version."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            first_root = root / "first"
            first_root.mkdir()
            first_artifact = first_root / "tool.zip"
            with zipfile.ZipFile(first_artifact, "w") as archive:
                archive.writestr("tool.exe", b"original")
            first_bundle, first_checksum, state = self._bundle(
                first_root, first_artifact, managed_root=managed
            )
            installed = self._run(
                first_bundle, first_checksum, first_artifact, mode="install"
            )
            self.assertEqual(installed.returncode, 0, installed.stderr)
            previous_state = state.read_bytes()
            second_root = root / "second"
            second_root.mkdir()
            second_artifact = second_root / "tool.zip"
            with zipfile.ZipFile(second_artifact, "w") as archive:
                archive.writestr("tool.exe", b"different")
            second_bundle, second_checksum, _ = self._bundle(
                second_root,
                second_artifact,
                managed_root=managed,
                release_path=managed / "releases" / "1.0.0-repack",
            )

            rejected = self._run(
                second_bundle, second_checksum, second_artifact, mode="upgrade"
            )

            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("same release version", rejected.stderr)
            self.assertEqual(state.read_bytes(), previous_state)
            self.assertFalse((managed / "releases/1.0.0-repack").exists())

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_lock_conflict_fails_before_fetch(self) -> None:
        """Reject a concurrent run instead of starting a fixed download."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            bundle_root = root / "bundle"
            bundle_root.mkdir()
            artifact = bundle_root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"binary")
            bundle, _, _ = self._bundle(
                bundle_root, artifact, managed_root=managed
            )
            lock = managed / "install.lock"
            lock.parent.mkdir(parents=True)
            lock.write_bytes(b"held")

            fetch_log = root / "fetch.log"
            fetch_log.write_text("", encoding="utf-8")
            command = (
                "function Invoke-WebRequest { "
                "param([string]$Uri, [string]$OutFile, "
                "[int]$MaximumRedirection, [switch]$UseBasicParsing); "
                f"Add-Content -LiteralPath {self._ps_quote(fetch_log)} -Value $Uri; "
                "throw 'unexpected fetch' }; "
                f"& {self._ps_quote(bundle / 'installer.ps1')} "
                "-Mode install -Source online -Json; exit $LASTEXITCODE"
            )
            completed = subprocess.run(
                [_windows_powershell(), "-NoProfile", "-ExecutionPolicy", "Bypass",
                 "-Command", command],
                capture_output=True, text=True, check=False,
            )

            self.assertEqual(completed.returncode, 2, completed.stderr)
            self.assertIn(
                "another installation owns the runtime lock", completed.stderr
            )
            self.assertEqual(len(fetch_log.read_text(encoding="utf-8-sig").splitlines()), 0)
            self.assertEqual(lock.read_bytes(), b"held")

    @unittest.skipUnless(sys.platform == "win32", "requires Windows runtime")
    def test_windows_state_write_failure_restores_pointer_and_state(self) -> None:
        """Restore activation and state, and name a restore step that fails."""
        for restore_fails in (False, True):
            with self.subTest(restore_fails=restore_fails), _temporary_directory() as temp:
                root = Path(temp).resolve()
                artifact = root / "tool.zip"
                with zipfile.ZipFile(artifact, "w") as archive:
                    archive.writestr("tool.exe", b"binary")
                bundle, checksum, state = self._bundle(root, artifact)
                installed = self._run(bundle, checksum, artifact, mode="install")
                self.assertEqual(installed.returncode, 0, installed.stderr)
                pointer = state.parent.parent / "current"
                previous_pointer = pointer.read_bytes()
                previous_state = state.read_bytes()
                binary = state.parent.parent / "releases/1.0.0/tool.exe"
                previous_binary = binary.read_bytes()
                upgrade, upgrade_checksum, _ = self._bundle(root, artifact, version="2.0.0")
                script_path = upgrade / "installer.ps1"
                script_checksum = _sha(script_path)
                failed = self._run(
                    upgrade, upgrade_checksum, artifact, mode="upgrade",
                    windows_fixture=(
                        # Deny replacement; rollback writes succeed only when the handle shares them.
                        f"$stateHandle = [IO.File]::Open({self._ps_quote(state)}, "
                        "[IO.FileMode]::Open, [IO.FileAccess]::Read, "
                        f"[IO.FileShare]::{'Read' if restore_fails else 'ReadWrite'})",
                        "if ($null -ne $stateHandle) { $stateHandle.Dispose() }",
                    ),
                )
                self.assertEqual(failed.returncode, 2, failed.stderr)
                self.assertIn('"Replace"', failed.stderr)
                if restore_fails:
                    self.assertIn("rollback failed (state)", failed.stderr)
                    self.assertNotIn("rollback failed (pointer)", failed.stderr)
                else:
                    self.assertNotIn("rollback failed", failed.stderr)
                self.assertEqual(_sha(script_path), script_checksum)
                self.assertEqual(pointer.read_bytes(), previous_pointer)
                self.assertEqual(state.read_bytes(), previous_state)
                self.assertEqual(binary.read_bytes(), previous_binary)
                self.assertFalse((binary.parent.parent / "2.0.0").exists())
                self.assertFalse((state.parent.parent / "install.lock").exists())
                self.assertFalse(list(state.parent.glob(".install-state-*.tmp")))

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_lock_cleanup_failure_does_not_emit_success_result(self) -> None:
        """A failed lock removal must suppress the unchanged result."""
        with _temporary_directory() as temp:
            root = Path(temp).resolve()
            artifact = root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"binary")
            bundle, checksum, state = self._bundle(root, artifact)
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            completed = self._run(
                bundle, checksum, artifact, mode="install",
                windows_fixture=(
                    f"$managedRoot = {self._ps_quote(state.parent.parent)}\n"
                    "$originalAcl = Get-Acl -LiteralPath $managedRoot\n"
                    "$blockedAcl = Get-Acl -LiteralPath $managedRoot\n"
                    "$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User\n"
                    # An unchanged install deletes only the lock below the managed root.
                    "$rule = [Security.AccessControl.FileSystemAccessRule]::new("
                    "$identity, [Security.AccessControl.FileSystemRights]'Delete, DeleteSubdirectoriesAndFiles', "
                    "[Security.AccessControl.InheritanceFlags]::ObjectInherit, "
                    "[Security.AccessControl.PropagationFlags]::None, "
                    "[Security.AccessControl.AccessControlType]::Deny)\n"
                    "$blockedAcl.AddAccessRule($rule)\n"
                    "Set-Acl -LiteralPath $managedRoot -AclObject $blockedAcl",
                    "if ($null -ne $originalAcl) { "
                    "Set-Acl -LiteralPath $managedRoot -AclObject $originalAcl }",
                ),
            )
            self.assertEqual(completed.returncode, 2, completed.stderr)
            self.assertEqual(completed.stdout, "")
            self.assertIn("cleanup failed (lock file)", completed.stderr)
            self.assertNotIn("rollback failed", completed.stderr)

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_installer_ignores_path_tar(self) -> None:
        """Ignore external PATH tools when extracting a validated ZIP."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            artifact = root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"binary")
            bundle, checksum, state = self._bundle(root, artifact)
            fake_bin = root / "fake-bin"
            fake_bin.mkdir()
            # PATH 上の tar が選ばれると展開に失敗する stub を先頭へ置く。
            fake_tar = fake_bin / "tar.cmd"
            fake_tar.write_text("@echo off\r\nexit /b 1\r\n", encoding="utf-8")
            environment = dict(os.environ)
            environment["PATH"] = f"{fake_bin}{os.pathsep}{environment['PATH']}"

            installed = self._run(
                bundle, checksum, artifact, mode="install", env=environment
            )

            self.assertEqual(installed.returncode, 0, installed.stderr)
            self.assertTrue(state.exists())
            self.assertEqual(
                (root / "managed/releases/1.0.0/tool.exe").read_bytes(), b"binary"
            )

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_repair_keeps_release_until_staging_succeeds(self) -> None:
        """Keep the installed release while the staged archive is unverified."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            managed = root / "managed"
            bundle_root = root / "bundle"
            bundle_root.mkdir()
            artifact = bundle_root / "tool.zip"
            with zipfile.ZipFile(artifact, "w") as archive:
                archive.writestr("tool.exe", b"original")
            bundle, checksum, _ = self._bundle(
                bundle_root, artifact, managed_root=managed
            )
            installed = self._run(bundle, checksum, artifact, mode="install")
            self.assertEqual(installed.returncode, 0, installed.stderr)
            release_binary = managed / "releases/1.0.0/tool.exe"
            release_binary.write_bytes(b"damaged")
            pointer = managed / "current"
            state = managed / "state/install.state"
            previous_pointer = pointer.read_bytes()
            previous_state = state.read_bytes()
            script_path = bundle / "installer.ps1"
            script_checksum = _sha(script_path)
            failed = self._run(
                bundle, checksum, artifact, mode="repair",
                windows_fixture=(
                    f"$managedRoot = {self._ps_quote(managed)}\n"
                    "$originalAcl = Get-Acl -LiteralPath $managedRoot\n"
                    "$blockedAcl = Get-Acl -LiteralPath $managedRoot\n"
                    "$identity = [Security.Principal.WindowsIdentity]::GetCurrent().User\n"
                    # Files remain writable; only managed staging creation fails.
                    "$rule = [Security.AccessControl.FileSystemAccessRule]::new("
                    "$identity, [Security.AccessControl.FileSystemRights]::CreateDirectories, "
                    "[Security.AccessControl.InheritanceFlags]::None, "
                    "[Security.AccessControl.PropagationFlags]::None, "
                    "[Security.AccessControl.AccessControlType]::Deny)\n"
                    "$blockedAcl.AddAccessRule($rule)\n"
                    "Set-Acl -LiteralPath $managedRoot -AclObject $blockedAcl",
                    "if ($null -ne $originalAcl) { "
                    "Set-Acl -LiteralPath $managedRoot -AclObject $originalAcl }",
                ),
            )

            self.assertEqual(failed.returncode, 2, failed.stderr)
            self.assertIn('"ExtractToDirectory"', failed.stderr)
            self.assertNotIn("rollback failed", failed.stderr)
            self.assertEqual(_sha(script_path), script_checksum)
            self.assertEqual(pointer.read_bytes(), previous_pointer)
            self.assertEqual(state.read_bytes(), previous_state)
            self.assertEqual(release_binary.read_bytes(), b"damaged")
            self.assertFalse(list(managed.glob(".previous-release-*")))
            self.assertFalse(list(managed.glob(".staging-*")))
            self.assertFalse((managed / "install.lock").exists())

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_launcher_replace_failure_keeps_previous_launcher(self) -> None:
        """Keep the previous launcher and leave no temporary launcher behind."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            environment = dict(os.environ)
            environment["LOCALAPPDATA"] = str(root)
            first_root = root / "first"
            first_root.mkdir()
            first_output, first_artifact = self._per_user_windows_bundle(first_root)
            installed = self._run(
                first_output, "", first_artifact, mode="install", env=environment
            )
            self.assertEqual(installed.returncode, 0, installed.stderr)
            launcher = root / "Programs/example-vendor/example-app/bin/example-app.exe"
            previous_launcher = launcher.read_bytes()
            launcher.chmod(stat.S_IREAD)
            second_root = root / "second"
            second_root.mkdir()
            second_output, second_artifact = self._per_user_windows_bundle(
                second_root, version="2.0.0"
            )

            failed = self._run(
                second_output, "", second_artifact, mode="upgrade", env=environment
            )

            self.assertNotEqual(failed.returncode, 0)
            launcher.chmod(stat.S_IWRITE)
            self.assertEqual(launcher.read_bytes(), previous_launcher)
            self.assertFalse(list(launcher.parent.glob(".launcher-*.tmp")))

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_reports_command_resolution_after_install_and_noop(self) -> None:
        """Report another or missing PATH resolution without failing, never on dry-run."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            output, artifact = self._per_user_windows_bundle(root)
            directory = root / "Programs\\example-vendor\\example-app\\bin"
            other = root / "other"
            other.mkdir()
            (other / "example-app.cmd").write_text("@echo off\n", encoding="utf-8")
            environment = dict(os.environ, LOCALAPPDATA=str(root))
            system = environment["PATH"].split(os.pathsep)
            launcher = directory / "example-app.exe"
            missing = (
                "installer notice: example-app was not found on PATH; "
                f"installed launcher is {launcher}"
            )
            shadowed = (
                "installer notice: example-app on PATH resolves to "
                f"{other / 'example-app.cmd'}; installed launcher is {launcher}"
            )
            for index, (entries, expected) in enumerate((
                ([], missing),
                ([directory], None),
                ([f"{str(directory).upper()}\\"], None),
                ([directory, other], None),
                ([other, directory], shadowed),
                ([other], shadowed),
            )):
                # Each PATH state starts without an install so install and no-op both run it.
                for installed in (root / "example-vendor", root / "Programs"):
                    if installed.exists():
                        shutil.rmtree(installed)
                environment["PATH"] = os.pathsep.join([*map(str, entries), *system])
                for mode, result, notice in (
                    ("dry-run", "dry-run", None),
                    ("install", "success", expected),
                    ("install", "unchanged", expected),
                ):
                    with self.subTest(case=index, result=result):
                        completed = self._run(
                            output, "", artifact, mode=mode, env=environment
                        )
                        self.assertEqual(completed.returncode, 0, completed.stderr)
                        if notice is None:
                            self.assertNotIn("installer notice", completed.stderr)
                        else:
                            # PATHEXT decides the reported extension's case.
                            self.assertIn(notice.lower(), completed.stderr.lower())
                        self.assertEqual(json.loads(completed.stdout)["result"], result)

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_rejects_unmanaged_launcher_symlink_with_target(self) -> None:
        """Name the launcher link and its target, and keep both unchanged."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            output, artifact = self._per_user_windows_bundle(root)
            environment = dict(os.environ, LOCALAPPDATA=str(root))
            launcher = root / "Programs/example-vendor/example-app/bin/example-app.exe"
            launcher.parent.mkdir(parents=True)
            user_target = root / "user-target.exe"
            user_target.write_bytes(b"user file")
            launcher.symlink_to(user_target)

            completed = self._run(output, "", artifact, mode="install", env=environment)

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("not installer-managed", completed.stderr)
            self.assertIn("example-app.exe -> ", completed.stderr)
            self.assertIn("user-target.exe", completed.stderr)
            self.assertTrue(launcher.is_symlink())
            self.assertEqual(user_target.read_bytes(), b"user file")

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_rejects_unmanaged_launcher_copy(self) -> None:
        """Keep an existing non-managed launcher copy unchanged."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            output, artifact = self._per_user_windows_bundle(root)
            environment = dict(os.environ)
            environment["LOCALAPPDATA"] = str(root)
            launcher = root / "Programs/example-vendor/example-app/bin/example-app.exe"
            launcher.parent.mkdir(parents=True)
            launcher.write_bytes(b"user file")

            completed = self._run(output, "", artifact, mode="install", env=environment)

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("not installer-managed", completed.stderr)
            self.assertIn("example-app.exe", completed.stderr)
            self.assertEqual(launcher.read_bytes(), b"user file")

    @unittest.skipUnless(
        sys.platform == "win32",
        "PowerShell runtime test requires Windows",
    )
    def test_windows_rejects_launcher_parent_traversal(self) -> None:
        """Reject empty and relative launcher components if assembly is bypassed."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            output, artifact = self._per_user_windows_bundle(root)
            environment = dict(os.environ)
            environment["LOCALAPPDATA"] = str(root)
            script_path = output / "installer.ps1"
            script = script_path.read_text(encoding="utf-8")
            rewritten = re.sub(
                r"\$LAUNCHER_PATH = \S+",
                lambda _match: (
                    "$LAUNCHER_PATH = '%LOCALAPPDATA%\\Programs\\..\\evil.exe'"
                ),
                script,
                count=1,
            )
            self.assertNotEqual(rewritten, script)
            script_path.write_text(rewritten, encoding="utf-8")

            completed = self._run(output, "", artifact, mode="dry-run", env=environment)

            self.assertNotEqual(completed.returncode, 0)
            self.assertIn("must not contain", completed.stderr)

    @unittest.skipUnless(sys.platform == "win32", "requires Windows junctions")
    def test_windows_rejects_relative_launcher_when_assembly_is_bypassed(self) -> None:
        """Reject relative runtime input before working-directory resolution."""
        for launcher in (
            "example-app.exe", "C:example-app.exe",
            "\\example-app.exe", "/example-app.exe",
        ):
            with self.subTest(launcher=launcher), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                output, artifact = self._per_user_windows_bundle(root, system_wide=True)
                environment = dict(os.environ, ProgramFiles=str(root / "Program Files"))
                script_path = output / "installer.ps1"
                script = script_path.read_text(encoding="utf-8")
                rewritten = re.sub(
                    r"\$LAUNCHER_PATH = [^\n]+",
                    lambda _match: f"$LAUNCHER_PATH = '{launcher}'",
                    script,
                    count=1,
                )
                self.assertNotEqual(rewritten, script)
                script_path.write_text(rewritten, encoding="utf-8")
                completed = self._run(
                    output, "", artifact, mode="dry-run", env=environment
                )
                self.assertNotEqual(completed.returncode, 0)
                self.assertIn("launcher path must be absolute", completed.stderr)
                self.assertFalse((root / "managed").exists())

    @unittest.skipUnless(sys.platform == "win32", "requires Windows junctions")
    def test_windows_rejects_launcher_parent_junction_without_changes(self) -> None:
        """Reject redirected Windows launcher parents before placement."""
        for mode in ("install", "dry-run"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                output, artifact = self._per_user_windows_bundle(root)
                environment = dict(os.environ, LOCALAPPDATA=str(root))
                outside = root / "outside"
                outside.mkdir()
                junction = root / "Programs"
                created = subprocess.run(
                    ["cmd", "/c", "mklink", "/J", str(junction), str(outside)],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(created.returncode, 0, created.stderr)
                try:
                    completed = self._run(
                        output, "", artifact, mode=mode, env=environment
                    )
                    self.assertNotEqual(completed.returncode, 0)
                    self.assertIn("reparse point", completed.stderr)
                    self.assertEqual(list(outside.iterdir()), [])
                    self.assertFalse((root / "example-vendor").exists())
                finally:
                    junction.rmdir()

    @unittest.skipUnless(sys.platform == "win32", "requires Windows runtime")
    def test_windows_system_wide_checks_target_program_files(self) -> None:
        """Accept the target base and reject a different base without placement."""
        for accepted in (True, False):
            with self.subTest(accepted=accepted), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                output, artifact = self._per_user_windows_bundle(root, system_wide=True)
                script_path = output / "installer.ps1"
                program_files = root / ("Program Files" if accepted else "other-base")
                manifest_path = next(output.glob("manifest-*.json"))
                # Set the fixture base after PowerShell starts, in the installer process.
                command = (
                    "$ErrorActionPreference = 'Stop'; $LASTEXITCODE = 0; "
                    f"$env:ProgramFiles = {self._ps_quote(program_files)}; "
                    f"if ($env:ProgramFiles -cne {self._ps_quote(program_files)}) "
                    "{ throw 'test ProgramFiles setup failed' }; "
                    f"& {self._ps_quote(script_path)} -Mode install -Source offline "
                    f"-Json -Manifest {self._ps_quote(manifest_path)} "
                    f"-Artifact {self._ps_quote(artifact)}; exit $LASTEXITCODE"
                )
                completed = subprocess.run(
                    [
                        _windows_powershell(), "-NoProfile", "-ExecutionPolicy", "Bypass",
                        "-Command", command,
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                )
                if accepted:
                    self.assertEqual(completed.returncode, 0, completed.stderr)
                    self.assertTrue((root / "Program Files/example-app.exe").is_file())
                else:
                    self.assertNotEqual(completed.returncode, 0)
                    self.assertIn("outside the allowed base", completed.stderr)
                    self.assertFalse((root / "managed").exists())
                    self.assertFalse((root / "Program Files").exists())

    @unittest.skipUnless(sys.platform == "win32", "requires Windows runtime")
    def test_windows_dry_run_rejects_unsafe_existing_state(self) -> None:
        """Reject unsafe existing Windows paths without changing them."""
        for case in ("launcher", "state", "pointer"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as temp:
                root = Path(temp).resolve()
                output, artifact = self._per_user_windows_bundle(root)
                environment = dict(os.environ, LOCALAPPDATA=str(root))
                managed = root / "example-vendor/example-app/standalone"
                paths = {
                    "launcher": root
                    / "Programs/example-vendor/example-app/bin/example-app.exe",
                    "state": managed / "state/install.state",
                    "pointer": managed / "current",
                }
                path = paths[case]
                path.parent.mkdir(parents=True)
                path.write_bytes(b"user data" if case != "pointer" else b"")
                before = path.read_bytes()
                completed = self._run(
                    output, "", artifact, mode="dry-run", env=environment
                )
                self.assertNotEqual(completed.returncode, 0)
                self.assertEqual(path.read_bytes(), before)
                self.assertFalse((managed / "releases").exists())
                self.assertFalse((managed / "install.lock").exists())


if __name__ == "__main__":
    unittest.main()
