import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { describe, test, expect } from 'vitest';
import { calls, cargoBinaryTool, registeredFailures, root } from './support/cargo-binary.mjs';

const yaml = createRequire(path.join(root, 'runtime/preset/package.json'))('yaml');
const action = yaml.parse(fs.readFileSync(path.join(root, 'actions/ci-quality-toolchain/action.yml'), 'utf8'));
const { fixture, run, withRegisteredFailure, expectNoFallback } = cargoBinaryTool({
  tool: 'cargo-deny', version: '0.20.2', otherVersion: '0.20.1', defaultTarget: 'x86_64-unknown-linux-musl',
  archiveFor: (target) => {
    const stem = `cargo-deny-0.20.2-${target}`;
    return { stem, name: `${stem}.tar.gz` };
  },
});

describe('contract.ci-quality-toolchain.preparation', () => {
  const installVerifiedCargoDeny = (mode) => {
    for (const [system, machine, target] of [
      ['Linux', 'x86_64', 'x86_64-unknown-linux-musl'],
      ['Linux', 'aarch64', 'aarch64-unknown-linux-musl'],
      ['Darwin', 'arm64', 'aarch64-apple-darwin'],
      ['Darwin', 'x86_64', 'x86_64-apple-darwin'],
      ['MINGW64_NT-10.0', 'x86_64', 'x86_64-pc-windows-msvc'],
    ]) {
      // Arrange
      const f = fixture(target);
      try {
        // Act
        const result = run(f, { FIXTURE_OS: system, FIXTURE_ARCH: machine });
        // Assert
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(`installed verified ${target} binary`);
        if (mode === 'steps') {
          expect(calls(f)).toBe('curl\ntar\n');
          const installed = fs.readFileSync(f.env.GITHUB_PATH, 'utf8').trim();
          expect(fs.readdirSync(installed)).toEqual([target.endsWith('windows-msvc') ? 'cargo-deny.exe' : 'cargo-deny']);
        }
      } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
    }
  };

  // contract_id: contract.ci-quality-toolchain.preparation
  // flow_id: quality-toolchain-cargo-deny-prebuilt
  test('verified cargo-deny archive is extracted executed and exported without cargo compilation', () => installVerifiedCargoDeny('result'));

  // evidence_role: supplemental
  // The external command sequence and the exported PATH directory are implementation steps that no contract guarantee covers.
  // flow_id: quality-toolchain-cargo-deny-prebuilt
  test('verified cargo-deny archive is downloaded and extracted before its directory is exported', () => installVerifiedCargoDeny('steps'));

  // contract_id: contract.ci-quality-toolchain.preparation
  test('unregistered cargo-deny versions and targets retain source install and its exit status', () => {
    // Arrange
    const f = fixture();
    try {
      for (const env of [{ CI_CARGO_DENY_VERSION: '0.19.9' }, { FIXTURE_OS: 'MINGW64_NT-10.0', FIXTURE_ARCH: 'aarch64' }, { FIXTURE_OS: 'FreeBSD' }]) {
        fs.writeFileSync(f.env.CALLS, '');
        // Act
        const result = run(f, { ...env, CARGO_EXIT: '17' });
        // Assert
        expect(result.status).toBe(17);
        expect(calls(f)).toBe(`cargo install cargo-deny --locked --version ${env.CI_CARGO_DENY_VERSION ?? '0.20.2'}\n`);
        expect(fs.existsSync(f.env.GITHUB_PATH)).toBe(false);
      }
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
  });

  // contract_id: contract.ci-quality-toolchain.preparation
  test('registered cargo-deny asset failures stop the preparation', () => {
    for (const failure of registeredFailures) {
      withRegisteredFailure(failure, (_f, result) => expect(result.status, failure).not.toBe(0));
    }
  });

  // evidence_role: supplemental
  // Falling back to a source install, exporting PATH and leaving an extracted directory are implementation steps that no contract guarantee covers.
  test('registered cargo-deny asset failures neither fall back to source install nor export PATH', () => {
    for (const failure of registeredFailures) {
      expectNoFallback(failure);
    }
  });

  // contract_id: contract.ci-quality-toolchain.preparation
  test('invalid cargo-deny version stops before download or source install', () => {
    // Arrange
    const f = fixture();
    const validation = action.runs.steps.find((step) => step.id === 'validate-inputs').run;
    const selected = (profile, deny) => ({ ...process.env, CI_LANGUAGE_PROFILE: profile, CI_TOOLCHAIN_VERSION: '1.90.0', CI_UV_VERSION: '0.8.0', CI_CARGO_AUDIT_VERSION: '0.22.2', CI_CARGO_DENY_VERSION: deny });
    try {
      for (const version of ['', 'latest', '0.20.2\n', '../0.20.2']) {
        // Act
        const result = run(f, { CI_CARGO_DENY_VERSION: version });
        // Assert
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('quality-toolchain-cargo-deny-version-invalid');
      }
      for (const [profile, deny] of [['rust', 'latest'], ['rust', '0.20'], ['python', '0.20.2'], ['typescript', '0.20.2']]) {
        // Act
        const result = spawnSync('bash', ['-c', validation], { encoding: 'utf8', env: selected(profile, deny) });
        // Assert
        expect(result.status, `${profile} ${deny}`).toBe(1);
        expect(result.stderr).toContain('quality-toolchain-cargo-deny-version-invalid');
      }
      for (const deny of ['0.19.8', '0.1.0', '0.20.0-rc.1']) {
        // Act
        const result = spawnSync('bash', ['-c', validation], { encoding: 'utf8', env: selected('rust', deny) });
        // Assert
        expect(result.status, deny).toBe(1);
        expect(result.stderr).toContain('quality-toolchain-cargo-deny-version-unsupported');
      }
      for (const [profile, deny] of [['rust', '0.20.2'], ['rust', '0.20.0'], ['rust', '0.20.0+build'], ['rust', '0.20.1-rc.1'], ['rust', '0.21.0-rc.1'], ['rust', '1.0.0'], ['rust', ''], ['python', '']]) {
        expect(spawnSync('bash', ['-c', validation], { encoding: 'utf8', env: selected(profile, deny) }).status, `${profile} ${deny}`).toBe(0);
      }
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
  });

  // evidence_role: supplemental
  // Running no external command after an invalid version is a side effect that no contract guarantee covers.
  test('invalid cargo-deny version runs no external command', () => {
    // Arrange
    const f = fixture();
    try {
      for (const version of ['', 'latest', '0.20.2\n', '../0.20.2']) {
        // Act
        const result = run(f, { CI_CARGO_DENY_VERSION: version });
        // Assert
        expect(result.status).toBe(1);
        expect(calls(f)).toBe('');
      }
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
  });
});
