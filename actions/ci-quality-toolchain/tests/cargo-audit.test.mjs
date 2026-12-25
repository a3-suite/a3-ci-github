import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, test, expect } from 'vitest';
import { calls, cargoBinaryTool, packTar, registeredFailures } from './support/cargo-binary.mjs';

const { fixture, run, withRegisteredFailure, expectNoFallback } = cargoBinaryTool({
  tool: 'cargo-audit', version: '0.22.2', otherVersion: '0.22.1', defaultTarget: 'x86_64-unknown-linux-gnu',
  archiveFor: (target) => {
    const stem = `cargo-audit-${target}-v0.22.2`;
    return { stem, name: `${stem}.${target.endsWith('windows-msvc') ? 'zip' : 'tgz'}` };
  },
  pack: (archive, directory, stem, binary) => archive.endsWith('.zip')
    ? spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import zipfile,sys; z=zipfile.ZipFile(sys.argv[1],"w"); z.write(sys.argv[2],sys.argv[3]); z.close()', archive, path.join(directory, stem, binary), `${stem}/${binary}`])
    : packTar(archive, directory, stem),
  prepare: (directory, mock) => {
    mock('getconf', '[[ "$FIXTURE_LIBC" == gnu ]]');
    mock('ldd', 'echo "$FIXTURE_LIBC"');
    fs.mkdirSync(path.join(directory, 'System32'));
    // Windows bsdtar reads ZIP, but the host tar may be GNU tar, so the stand-in reads the member with Python.
    fs.writeFileSync(path.join(directory, 'System32/tar.exe'), `#!/bin/bash\necho tar.exe >> "$CALLS"\n[[ "${'${FAILURE:-}'}" != extract ]] || exit 9\n[[ "$1" == -xOf ]] || exit 98\nexec python3 -c 'import sys, zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))' "$2" "$3"\n`, { mode: 0o700 });
    mock('tar.exe', 'echo wrong-tar >> "$CALLS"\nexit 99');
    return { SYSTEMROOT: directory, FIXTURE_LIBC: 'gnu' };
  },
});

describe('contract.ci-quality-toolchain.preparation', () => {
  // contract_id: contract.ci-quality-toolchain.preparation
  // flow_id: quality-toolchain-cargo-audit-prebuilt
  test('verified archive is extracted executed and exported without cargo compilation', () => {
    for (const [system, machine, libc, target] of [
      ['Linux', 'x86_64', 'gnu', 'x86_64-unknown-linux-gnu'],
      ['Linux', 'x86_64', 'musl', 'x86_64-unknown-linux-musl'],
      ['Linux', 'aarch64', 'gnu', 'aarch64-unknown-linux-gnu'],
      ['Darwin', 'arm64', '', 'aarch64-apple-darwin'],
      ['Darwin', 'x86_64', '', 'x86_64-apple-darwin'],
      ['MINGW64_NT-10.0', 'x86_64', '', 'x86_64-pc-windows-msvc'],
    ]) {
      const f = fixture(target);
      try {
        const result = run(f, { FIXTURE_OS: system, FIXTURE_ARCH: machine, FIXTURE_LIBC: libc });
        expect(result.status, result.stderr).toBe(0);
        expect(calls(f)).toBe(`curl\n${system.startsWith('MINGW') ? 'tar.exe' : 'tar'}\n`);
        const installed = fs.readFileSync(f.env.GITHUB_PATH, 'utf8').trim();
        expect(fs.readdirSync(installed)).toEqual([target.endsWith('windows-msvc') ? 'cargo-audit.exe' : 'cargo-audit']);
        expect(result.stdout).toContain(`installed verified ${target} binary`);
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
    }
  });

  // contract_id: contract.ci-quality-toolchain.preparation
  test('unregistered versions and targets retain source install and its exit status', () => {
    const f = fixture();
    try {
      for (const env of [{ CI_CARGO_AUDIT_VERSION: '0.21.0' }, { FIXTURE_OS: 'MINGW64_NT-10.0', FIXTURE_ARCH: 'aarch64' }, { FIXTURE_ARCH: 'aarch64', FIXTURE_LIBC: 'musl' }]) {
        fs.writeFileSync(f.env.CALLS, '');
        const result = run(f, { ...env, CARGO_EXIT: '17' });
        expect(result.status).toBe(17);
        expect(calls(f)).toBe(`cargo install cargo-audit --locked --version ${env.CI_CARGO_AUDIT_VERSION ?? '0.22.2'}\n`);
        expect(fs.existsSync(f.env.GITHUB_PATH)).toBe(false);
      }
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
  });

  // contract_id: contract.ci-quality-toolchain.preparation
  test('registered asset failures stop the preparation', () => {
    for (const failure of registeredFailures) {
      withRegisteredFailure(failure, (_f, result) => expect(result.status, failure).not.toBe(0));
    }
  });

  // evidence_role: supplemental
  // Falling back to a source install, exporting PATH and leaving an extracted directory are implementation steps that no contract guarantee covers.
  test('registered asset failures neither fall back to source install nor export PATH', () => {
    for (const failure of registeredFailures) {
      expectNoFallback(failure);
    }
  });

  // contract_id: contract.ci-quality-toolchain.preparation
  test('invalid cargo-audit version stops before download or source install', () => {
    const f = fixture();
    try {
      for (const version of ['', 'latest', '0.22.2\n', '../0.22.2']) {
        const result = run(f, { CI_CARGO_AUDIT_VERSION: version });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('quality-toolchain-cargo-audit-version-invalid');
        expect(calls(f)).toBe('');
      }
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
  });
});
