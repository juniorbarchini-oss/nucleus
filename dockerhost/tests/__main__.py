"""Run every test, several at a time: python3 -m tests [name part ...] [-name part to leave out ...]"""
import concurrent.futures
import multiprocessing
import os
import sys
import time
import unittest
from pathlib import Path


def names(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from names(item)
        else:
            yield item.id()


def weight(name):
    """Long tests first, so that none of them is left alone at the end."""
    return "test_cuts." not in name


def one(name):
    result = unittest.TestResult()
    unittest.defaultTestLoader.loadTestsFromName(name).run(result)
    return name, [f"{test}\n{trace}" for test, trace in result.errors + result.failures]


if __name__ == "__main__":
    here = Path(__file__).parent
    loader = unittest.defaultTestLoader
    found = list(names(loader.discover(str(here), top_level_dir=str(here.parent))))
    if loader.errors:
        sys.exit("\n".join(loader.errors))
    without = [a[1:] for a in sys.argv[1:] if a.startswith("-")]
    only = [a for a in sys.argv[1:] if not a.startswith("-")]
    chosen = [n for n in found if (not only or any(part in n for part in only)) and not any(part in n for part in without)]
    started, failed = time.monotonic(), 0
    workers = min(8, os.cpu_count() or 1)
    with concurrent.futures.ProcessPoolExecutor(workers, multiprocessing.get_context("fork")) as pool:
        for job in concurrent.futures.as_completed(pool.submit(one, name) for name in sorted(chosen, key=weight)):
            _, problems = job.result()
            failed += bool(problems)
            for problem in problems:
                print("=" * 70, problem, sep="\n")
    print(f"{len(chosen)} tests, {failed} failed, {time.monotonic() - started:.1f} s")
    sys.exit(bool(failed) or not chosen)
