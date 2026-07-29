#!/usr/bin/env python3
"""Compare cached bench/run.sh results across engines.

    bench/compare.py <cache dir> [engine ...]

Reads every <engine>-<stamp>/ directory under the given cache directory and
prints one summary table plus one per-benchmark table.

The summary geomean is taken over the benchmarks every listed engine scored,
not over each engine's own successes. An engine that fails the slow half of the
suite would otherwise look fast for failing, and the failures here are mostly
missing host surface rather than engine limits, so the average of what is left
is the only number that compares engines to each other.

Only directories sharing one harness stamp are compared. A stamp is the hash of
the files that decide what runs and how it is timed, so results from two stamps
are two different measurements and averaging them would be silent nonsense.
"""

import json
import math
import os
import sys
from collections import defaultdict


def load(cache_dir):
    """(engine -> stamp -> {benchmark: (status, score)}, stamp -> newest mtime)"""
    runs = defaultdict(dict)
    written = {}
    for entry in sorted(os.listdir(cache_dir)):
        path = os.path.join(cache_dir, entry)
        if not os.path.isdir(path):
            continue
        # <engine>-<version>-<harness stamp>, and the version may itself carry
        # dashes, so split from the right and take the last field as the stamp.
        head, _, stamp = entry.rpartition("-")
        engine = head.partition("-")[0]
        results = {}
        for name in sorted(os.listdir(path)):
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(path, name)) as f:
                    r = json.load(f)
            except ValueError as e:
                # A result whose note did not survive being pasted into JSON.
                # It is one benchmark's verdict, so say which and carry on; the
                # alternative is that one bad note hides every other engine.
                print(f"skipping {entry}/{name}: {e}", file=sys.stderr)
                continue
            results[r["benchmark"]] = (r["status"], r["score"])
        if results:
            runs[engine][stamp] = results
            written[stamp] = max(written.get(stamp, 0), os.path.getmtime(path))
    return runs, written


def geomean(values):
    return math.exp(sum(math.log(v) for v in values) / len(values))


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cache_dir = sys.argv[1]
    wanted = sys.argv[2:]
    runs, written = load(cache_dir)

    # One stamp, chosen as the one the most engines share and, where several are
    # tied, the one written last. The tiebreak is not cosmetic: a harness fix
    # leaves behind a stamp that every engine ran under and that one engine ran
    # under wrongly, which is exactly a tie, and sorting on the hash would pick
    # between them by an accident of hexadecimal.
    #
    # Anything not on the chosen stamp is a measurement of a different harness
    # and is reported as skipped rather than quietly folded in.
    counts = defaultdict(int)
    for stamps in runs.values():
        for stamp in stamps:
            counts[stamp] += 1
    stamp = max(counts, key=lambda s: (counts[s], written[s]))

    engines = {}
    for engine, stamps in runs.items():
        if wanted and engine not in wanted:
            continue
        if stamp in stamps:
            engines[engine] = stamps[stamp]
        else:
            print(f"skipping {engine}: no results at harness {stamp}", file=sys.stderr)

    order = wanted or sorted(engines)
    order = [e for e in order if e in engines]
    if not order:
        sys.exit("no engines to compare")

    scored = {e: {b: s for b, (st, s) in r.items() if st == "OK" and s} for e, r in engines.items()}
    common = set.intersection(*(set(scored[e]) for e in order))
    common = sorted(common)

    print(f"harness {stamp}, {len(common)} benchmarks scored by all {len(order)} engines\n")
    print(f"{'engine':<8} {'ran':>7} {'geomean':>9} {'vs first':>9}")
    base = geomean([scored[order[0]][b] for b in common])
    for e in order:
        ran = sum(1 for st, _ in engines[e].values() if st == "OK")
        g = geomean([scored[e][b] for b in common])
        print(f"{e:<8} {ran:>4}/{len(engines[e]):<3} {g:>9.1f} {g / base:>8.2f}x")

    print()
    print(f"{'benchmark':<28}" + "".join(f"{e:>9}" for e in order))
    for b in common:
        print(f"{b:<28}" + "".join(f"{scored[e][b]:>9.2f}" for e in order))


if __name__ == "__main__":
    main()
