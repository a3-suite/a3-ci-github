"""Run every installer test, dealt to parallel processes, and fail when any test is lost."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import unittest
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DIRECTORY = Path(__file__).resolve().parent
# Tests are dealt individually, because one suite file holds about half of the total time.
# More shards than workers keeps each process short, so its timeout tolerates a busy machine.
SHARD_COUNT = 15
WORKER_COUNT = 5
# A timeout means a test regressed: investigate its performance or split it before raising the limit.
# Slowest shard: measured 5s alone and 10-16s inside a full Vitest run; the limit is over 2x the latter.
SHARD_TIMEOUT_SECONDS = 40


def _test_ids(suite: unittest.TestSuite) -> Iterator[str]:
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _test_ids(item)
        else:
            yield item.id()


def _run_shard(tests: list[str]) -> tuple[int, str]:
    """Return the number of tests a passing shard ran, or the reason it failed."""
    try:
        completed = subprocess.run(
            [sys.executable, "-m", "unittest", *tests],
            check=False,
            capture_output=True,
            env={**os.environ, "PYTHONPATH": str(DIRECTORY)},
            timeout=SHARD_TIMEOUT_SECONDS,
        )
    except subprocess.TimeoutExpired as error:
        # Name the timeout so CPU contention is not read as a regression.
        output = (error.stderr or b"").decode(errors="replace")
        return 0, f"killed after the {SHARD_TIMEOUT_SECONDS}s timeout\n{output}"
    output = completed.stderr.decode(errors="replace")
    ran = re.search(r"^Ran (\d+) tests? in .*", output, re.MULTILINE | re.DOTALL)
    if completed.returncode != 0 or ran is None:
        return 0, f"exited with {completed.returncode}\n{output}"
    print(ran.group(0).strip(), file=sys.stderr, flush=True)
    return int(ran.group(1)), ""


def main() -> int:
    loader = unittest.TestLoader()
    tests = list(_test_ids(loader.discover(str(DIRECTORY))))
    if loader.errors:
        print("\n".join(loader.errors), file=sys.stderr)
        return 1

    shards = [tests[index::SHARD_COUNT] for index in range(SHARD_COUNT)]
    if not all(shards):
        print(f"only {len(tests)} tests were found", file=sys.stderr)
        return 1
    with ThreadPoolExecutor(max_workers=WORKER_COUNT) as executor:
        results = list(executor.map(_run_shard, shards))

    failures = [f"shard {index}: {reason}" for index, (_, reason) in enumerate(results) if reason]
    ran = sum(count for count, _ in results)
    if not failures and ran != len(tests):
        failures.append(f"found {len(tests)} tests but ran {ran}")
    if failures:
        print("\n".join(failures), file=sys.stderr)
        return 1
    print(f"Ran {ran} tests in {SHARD_COUNT} shards")
    return 0


if __name__ == "__main__":
    sys.exit(main())
