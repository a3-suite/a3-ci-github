import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const scripts = path.join(root, 'actions/ci-quality-toolchain/scripts');
const realTar = spawnSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
export const packTar = (archive, directory, stem) => spawnSync(realTar, ['-czf', archive, '-C', directory, stem]);
export const calls = f => fs.existsSync(f.env.CALLS) ? fs.readFileSync(f.env.CALLS, 'utf8') : '';
export const registeredFailures = ['checksum', 'download', 'extract', 'version', 'path', 'digest'];

// Each tool declares its own archive naming, packing and host probes; the fixture owns the shared install boundary.
export const cargoBinaryTool = ({ tool, version, otherVersion, defaultTarget, archiveFor, pack = packTar, prepare = () => ({}) }) => {
  const versionEnv = `CI_${tool.toUpperCase().replaceAll('-', '_')}_VERSION`;
  const fixture = (target = defaultTarget) => {
    fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
    const directory = fs.mkdtempSync(path.join(root, `tmp/${tool}-test-`));
    const bin = path.join(directory, 'bin');
    fs.mkdirSync(bin);
    const binary = target.endsWith('windows-msvc') ? `${tool}.exe` : tool;
    const { stem, name } = archiveFor(target);
    fs.mkdirSync(path.join(directory, stem));
    fs.writeFileSync(path.join(directory, stem, binary), `#!/bin/sh\necho "${tool} \${BINARY_VERSION:-${version}}"\n`, { mode: 0o700 });
    const archive = path.join(directory, name);
    expect(pack(archive, directory, stem, binary).status).toBe(0);
    for (const script of [`setup-${tool}.sh`, 'install-cargo-binary.sh']) fs.copyFileSync(path.join(scripts, script), path.join(directory, script));
    fs.writeFileSync(path.join(directory, `${tool}-sha256sums.txt`), `${createHash('sha256').update(fs.readFileSync(archive)).digest('hex')}  ${name}\n`);
    const mock = (file, content) => fs.writeFileSync(path.join(bin, file), `#!/bin/bash\n${content}\n`, { mode: 0o700 });
    mock('uname', 'if [[ "$1" == -s ]]; then echo "$FIXTURE_OS"; else echo "$FIXTURE_ARCH"; fi');
    mock('cygpath', 'echo "$2"');
    mock('curl', 'echo curl >> "$CALLS"\n[[ "${FAILURE:-}" != download ]] || exit 22\nwhile (( $# )); do if [[ "$1" == --output ]]; then shift; output=$1; fi; shift; done\ncp "$FIXTURE_ARCHIVE" "$output"');
    mock('tar', `echo tar >> "$CALLS"\n[[ "\${FAILURE:-}" != extract ]] || exit 9\nexec "${realTar}" "$@"`);
    mock('cargo', 'echo "cargo $*" >> "$CALLS"\nexit "${CARGO_EXIT:-0}"');
    return {
      directory, archive, name,
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
        [versionEnv]: version, RUNNER_TEMP: directory, GITHUB_PATH: path.join(directory, 'github-path'),
        CALLS: path.join(directory, 'calls'), FIXTURE_ARCHIVE: archive, FIXTURE_OS: 'Linux', FIXTURE_ARCH: 'x86_64', ...prepare(directory, mock) },
    };
  };
  const run = (f, env = {}) => spawnSync('bash', [path.join(f.directory, `setup-${tool}.sh`)], { encoding: 'utf8', env: { ...f.env, ...env } });
  const withRegisteredFailure = (failure, assertResult) => {
    // Arrange
    const f = fixture();
    try {
      if (failure === 'checksum') fs.appendFileSync(f.archive, 'modified');
      if (failure === 'digest') fs.writeFileSync(path.join(f.directory, `${tool}-sha256sums.txt`), `invalid  ${f.name}\n`);
      // Act
      const result = run(f, { FAILURE: failure, ...(failure === 'version' ? { BINARY_VERSION: otherVersion } : {}),
        ...(failure === 'path' ? { GITHUB_PATH: path.join(f.directory, 'missing/path') } : {}) });
      // Assert
      assertResult(f, result);
    } finally { fs.rmSync(f.directory, { recursive: true, force: true }); }
  };
  const expectNoFallback = (failure) => withRegisteredFailure(failure, (f) => {
    expect(calls(f), failure).not.toContain('cargo ');
    if (failure === 'checksum' || failure === 'download') expect(calls(f), failure).not.toContain('tar');
    if (failure === 'digest') expect(calls(f), failure).toBe('');
    expect(fs.existsSync(f.env.GITHUB_PATH), failure).toBe(false);
    expect(fs.readdirSync(f.directory).filter(name => name.startsWith(`${tool}-bin-`)), failure).toEqual([]);
  });
  return { fixture, run, withRegisteredFailure, expectNoFallback };
};
