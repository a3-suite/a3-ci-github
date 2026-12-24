import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
// Synchronous child processes block the worker, so Vitest's testTimeout cannot interrupt them; bound each call.
// A timeout means the call regressed: investigate its performance or split it before raising the limit.
// Single selected test: measured 0.07s; the limit is the 5s floor that absorbs process start-up jitter.
const spawnTimeoutMs = 5000;
// Coverage run of every Python suite in one call: measured 18-36s; the limit is about 5x the typical 18s.
const suiteTimeoutMs = 90000;
// Tests are dealt to a fixed number of parallel processes, because one suite file holds about half of the total time.
const pythonShardCount = 5;
// Slowest shard: measured 10-12s inside a full Vitest run; the limit is over 3x that to absorb CPU contention.
const pythonShardTimeoutMs = 40000;
const listTests = `import sys, unittest
def ids(suite):
    for item in suite:
        yield from ids(item) if isinstance(item, unittest.TestSuite) else [item.id()]
suite = unittest.defaultTestLoader.discover(sys.argv[1])
if unittest.defaultTestLoader.errors:
    sys.exit("\\n".join(unittest.defaultTestLoader.errors))
print("\\n".join(ids(suite)))`;
const execFileAsync = promisify(execFile);

describe('provider installer', () => {
  // evidence_role: supplemental
  // flow_id: provider-installer-runtime-regression
  // test_level: e2e
  describe('common regression', () => {
    test('executes provider assembly, builders and available native runtime safety regressions', async () => {
      // Arrange
      const directory = fileURLToPath(new URL('.', import.meta.url));
      const python = process.platform === 'win32' ? 'python' : 'python3';
      // Act
      const coverageOutput = process.env.A3_CI_INSTALLER_COVERAGE_OUTPUT;
      const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: directory };
      const tests = coverageOutput === undefined
        ? execFileSync(python, ['-c', listTests, directory], { env, encoding: 'utf8', timeout: spawnTimeoutMs }).trim().split(/\r?\n/) : [];
      const shards = Array.from({ length: pythonShardCount }, (_, shard) => tests.filter((_test, index) => index % pythonShardCount === shard));
      const results = coverageOutput === undefined
        ? await Promise.allSettled(shards.map((shard) => execFileAsync(python, ['-m', 'unittest', ...shard], { env, encoding: 'utf8', timeout: pythonShardTimeoutMs })))
        : [execFileSync(process.execPath, [fileURLToPath(new URL('../../../tests/coverage-tools/measure-installer-coverage.mjs', import.meta.url)), 'run', coverageOutput], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: suiteTimeoutMs })];
      // Assert
      // execFile reports a timeout only through killed; name it so CPU contention is not read as a regression.
      const failures = results.flatMap((result, index) => (result.status !== 'rejected' ? [] : [result.reason?.killed
        ? `shard ${index}: killed by ${result.reason.signal} after the ${pythonShardTimeoutMs}ms timeout\n${result.reason.stderr}`
        : String(result.reason?.stderr ?? result.reason)]));
      expect(failures, failures.join('\n')).toEqual([]);
      if (coverageOutput === undefined) {
        const ran = results.map((result) => Number(/^Ran (\d+) tests?/m.exec(result.value.stderr)?.[1]));
        expect(tests.length).toBeGreaterThan(pythonShardCount);
        expect(ran.reduce((total, count) => total + count, 0)).toBe(tests.length);
      }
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
