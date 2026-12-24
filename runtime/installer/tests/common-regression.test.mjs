import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
// Synchronous child processes block the worker, so Vitest's testTimeout cannot interrupt them; bound each call.
// A timeout means the call regressed: investigate its performance or split it before raising the limit.
// Single selected test: measured 0.07s; the limit is the 5s floor that absorbs process start-up jitter.
const spawnTimeoutMs = 5000;
// run_shards.py stops a slow shard itself and names it; this bounds the whole run just below the test's own timeout.
const runnerTimeoutMs = 110000;

describe('provider installer', () => {
  // evidence_role: supplemental
  // flow_id: provider-installer-runtime-regression
  // test_level: e2e
  describe('common regression', () => {
    test('executes provider assembly, builders and available native runtime safety regressions', () => {
      // Arrange
      const directory = fileURLToPath(new URL('.', import.meta.url));
      const python = process.platform === 'win32' ? 'python' : 'python3';
      const coverageOutput = process.env.A3_CI_INSTALLER_COVERAGE_OUTPUT;
      const [command, args] = coverageOutput === undefined
        ? [python, [`${directory}run_shards.py`]]
        : [process.execPath, [fileURLToPath(new URL('../../../tests/coverage-tools/measure-installer-coverage.mjs', import.meta.url)), 'run', coverageOutput]];
      // Act
      const output = execFileSync(command, args, { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', timeout: runnerTimeoutMs });
      // Assert
      expect(output).toMatch(/^Ran \d+ tests in \d+ shards$/m);
    }, 120000);
  });
});

describe('provider installer', () => {
  // evidence_role: supplemental
  // flow_id: standard-installer-entry-names
  // Runs the Python assembly unit test instead of the Action, so it is not evidence of the Action outputs contract.
  // test_level: e2e
  describe('standard entry names', () => {
    test('rejects nonstandard public names before generating output', () => {
      // Arrange
      const directory = fileURLToPath(new URL('.', import.meta.url));
      const python = process.platform === 'win32' ? 'python' : 'python3';
      // Act
      const result = execFileSync(python, ['-m', 'unittest', 'discover', '-s', directory, '-p', 'test_assembly.py', '-k', 'standard_entry_names_rejected'], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', timeout: spawnTimeoutMs });
      // Assert
      expect(typeof result).toBe('string');
    });
  });
});
