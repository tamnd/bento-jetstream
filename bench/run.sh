#!/bin/bash
#
# Run JetStream 3 one group at a time, one benchmark per process, and cache every
# result so a run that is interrupted resumes where it stopped and a run that has
# nothing new to do costs nothing.
#
# A whole default-set sweep on the interpreter is over an hour per engine, which
# is long enough that a dropped ssh session, a rebuilt binary or a second engine
# should not mean starting over. So each benchmark's result is written under a key
# that names everything the result depends on:
#
#     cache/<host>/<mode>/<engine>-<engine stamp>-<harness stamp>/<benchmark>.json
#
# The engine stamp is the version for a released engine and the binary's own hash
# for bento, which has no meaningful version string between releases. The harness
# stamp is a hash of the driver and the entry point, because a change to either
# changes what is measured. Nothing is ever invalidated: a new bento build gets a
# new stamp and a fresh directory, and node's results from last week stay valid
# because node did not change.
#
# Usage:
#     bench/run.sh <engine> [group ...]
#     bench/run.sh --sweep <engine>,<engine>,... [group ...]
#     bench/run.sh --list
#     bench/run.sh --status <engine> [group]
#
# Engines: bento, bento-aot, jsc, d8, sm, qjs, node, bun
# Groups:  a suite tag (octane, sunspider, wasm, ...), a benchmark name, or
#          "default" for the default set. With no group it runs the default set.
#
# --sweep runs every named engine on one benchmark before moving to the next.
# Prefer it whenever the numbers will be compared: on a shared machine, running
# each engine to completion in turn hands each of them a different half hour of
# someone else's load, and interleaving makes that noise common-mode instead.
#
# Environment:
#     JS_CACHE     where results live (default: bench/cache)
#     JS_ITER      iteration count (default: 5)
#     JS_WORST     worst-case count (default: 2)
#     JS_TIMEOUT   per-benchmark kill timeout in seconds (default: 300)
#     JS_FORCE     set to 1 to re-run benchmarks that are already cached
#
# The default 5 and 2 are fast mode. Five iterations leaves four after the driver
# drops the first, so a worst-case count above four would average over undefined
# and score NaN; that is why both have to come down together, and why fast-mode
# scores compare against each other and not against published JetStream numbers.

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE=${JS_CACHE:-$ROOT/bench/cache}
ITER=${JS_ITER:-5}
WORST=${JS_WORST:-2}
LIMIT=${JS_TIMEOUT:-300}
FORCE=${JS_FORCE:-0}
# QuickJS defaults to a stack an order of magnitude smaller than the JIT shells
# and several benchmarks recurse past it, so it is raised here rather than left
# to report a stack overflow that is the shell's default and not the engine's
# limit. It is not part of the cache key: it bounds what runs, not what is
# measured, and a benchmark that needs more than this fails either way.
QJS_STACK_KB=${JS_QJS_STACK_KB:-65536}
MODE="i${ITER}w${WORST}"
HOST=$(hostname -s 2>/dev/null || hostname)

die() { echo "bench/run.sh: $*" >&2; exit 2; }

hash_of() {
    if command -v sha256sum > /dev/null 2>&1; then sha256sum "$@" | sha256sum | cut -c1-12
    else shasum -a 256 "$@" | shasum -a 256 | cut -c1-12; fi
}

# What the engine is. A released engine reports a version; bento does not have one
# between releases, so its binary's hash stands in and changes exactly when the
# binary does.
#
# The three shells come from jsvu, which records what it installed in a status
# file, and that file is the version rather than anything the shell prints. Asking
# the shell does not work uniformly: d8 has version(), this SpiderMonkey build has
# no such function at all, and jsc's is a build number reached a different way. The
# status file has all three in one place and is written by the thing that decides
# what the binary is, so it is both simpler and more accurate than three probes.
jsvu_version() {
    local key=$1 v
    v=$(sed -n "s/.*\"$key\"[^\"]*\"\([^\"]*\)\".*/\1/p" "${JSVU_STATUS:-$HOME/.jsvu/status.json}" 2>/dev/null | head -1)
    # An engine installed some other way still needs a stamp that moves when the
    # binary does, so fall back to hashing it rather than collapsing every build
    # onto one cache key.
    [ -n "$v" ] || v=$(hash_of "$(command -v "$2")")
    printf '%s' "$v" | tr -c 'A-Za-z0-9.' '-'
}

engine_stamp() {
    case "$1" in
        bento|bento-aot) hash_of "$(command -v "${BENTO:-bento}")" ;;
        node) node -v | tr -d 'v' ;;
        bun) bun -v ;;
        d8) jsvu_version v8 d8 ;;
        sm) jsvu_version spidermonkey js ;;
        jsc) jsvu_version javascriptcore jsc ;;
        qjs) jsvu_version quickjs qjs ;;
        *) die "unknown engine: $1" ;;
    esac
}

# What the harness is. Every file that decides what runs, how it is timed, or what
# the host surface looks like is in the stamp, because a change to any of them is a
# change to the measurement and has to break the cache.
#
# There are two entry points and the stamp needs both. Naming only bento's left the
# three plain shells sharing a cache key across a change that decided whether they
# ran at all: the fix that declared isBento touched shell-config.js, so every
# engine's cached FAIL from before it stayed cached and looked like a verdict.
# A stamp that covers less than the harness does not fail loudly, it serves stale
# results, which is the one failure mode a cache must not have.
harness_stamp() {
    hash_of "$ROOT/JetStreamDriver.js" "$ROOT/bento-cli.js" "$ROOT/cli.js" \
        "$ROOT/utils/shell-config.js" "$ROOT/utils/params.js" "$ROOT/utils/quickjs-shim.js"
}

# The benchmark list for a group. A tag goes through the driver's own selection so
# the groups here are the groups the suite defines, not a second list to maintain.
group_members() {
    local group=$1
    "${BENTO:-bento}" run "$ROOT/bento-cli.js" -- --dump-test-list "--tag=$group" 2>/dev/null \
        | tr -d ' \r' | grep -v '^$'
}

# One benchmark, one process. The score is read off the driver's own Overall Score
# line, which is the same line every engine prints.
run_one() {
    local engine=$1 test=$2 out=$3
    local flags=(--iteration-count="$ITER" --worst-case-count="$WORST")
    local log=${out%.json}.log
    local -a cmd

    case "$engine" in
        bento) cmd=("${BENTO:-bento}" run "$ROOT/bento-cli.js" -- "${flags[@]}" "$test") ;;
        node)  cmd=(node "$ROOT/bento-cli.js" "${flags[@]}" "$test") ;;
        bun)   cmd=(bun "$ROOT/bento-cli.js" "${flags[@]}" "$test") ;;
        d8)    cmd=(d8 "$ROOT/cli.js" -- "${flags[@]}" "$test") ;;
        # No -- for SpiderMonkey. d8 and jsc need the separator to stop reading
        # their own flags, and both drop it before handing the rest over.
        # SpiderMonkey takes everything after the script path as scriptArgs
        # already, so the separator survives into cli.js's own parser and it
        # rejects it as an unknown flag.
        sm)    cmd=(js "$ROOT/cli.js" "${flags[@]}" "$test") ;;
        jsc)   cmd=(jsc "$ROOT/cli.js" -- "${flags[@]}" "$test") ;;
        # --std is what makes the std and os modules reachable as globals, and
        # the shim is written against them; without it the shim throws on its
        # first line and nothing else runs. -C forces classic-script parsing so
        # a benchmark that happens to contain `import` in a string is not
        # autodetected as a module. No -- here: qjs stops reading its own flags
        # at the first non-option argument, which is cli.js.
        qjs)   cmd=(qjs --std --stack-size "$QJS_STACK_KB" -I "$ROOT/utils/quickjs-shim.js" \
                   -C "$ROOT/cli.js" "${flags[@]}" "$test") ;;
        bento-aot) run_one_aot "$test" "$out"; return ;;
        *) die "unknown engine: $engine" ;;
    esac

    local begin
    begin=$(date +%s)
    # bento does not stop on SIGTERM, so the kill has to be SIGKILL, and 137 is
    # how a killed benchmark is told apart from one that failed on its own.
    ( cd "$ROOT" && timeout -s KILL "$LIMIT" "${cmd[@]}" ) > "$log" 2>&1
    local rc=$? dur=$(( $(date +%s) - begin ))
    local score
    score=$(grep -m1 '^Overall Score' "$log" | awk '{print $3}')

    if [ -n "$score" ] && [ "$score" != "NaN" ]; then
        write_result "$out" "$test" OK "$score" "$dur" ""
    elif [ "$rc" -eq 137 ]; then
        write_result "$out" "$test" TIMEOUT "" "$dur" "exceeded ${LIMIT}s"
    else
        write_result "$out" "$test" FAIL "" "$dur" "$(first_failure "$log")"
    fi
}

# The AOT path for one benchmark: emit the payload, compile it with `bento build`,
# run the compiled binary. The interpreter assembles the payload and will score the
# times afterwards, but neither of those is inside the measured window; the timing
# calls are in the compiled program.
#
# The iteration times are cached rather than scored here. Turning them into the
# suite's Score, Worst-Score and geomean is the driver's own arithmetic, and it is
# run over a finished cache in one pass:
#
#     bento run bento-cli.js -- --bento-aot-results=<the .aot dirs' results>
#
# which is a whole-run step, not a per-benchmark one.
#
# Scratch, not cache. A payload runs to megabytes and a compiled binary to tens
# of them, and keeping 85 of each would put gigabytes next to results that are a
# few hundred bytes apiece. Both are reproducible from the cached verdict and the
# log, so the wrapper drops the directory whichever of the five ways the attempt
# below ends. A RETURN trap would do the same in one line but outlives the
# function that set it, and would then fire on every later return.
run_one_aot() {
    local work=${2%.json}.aot
    aot_attempt "$@"
    local rc=$?
    rm -rf "$work"
    return $rc
}

aot_attempt() {
    local test=$1 out=$2
    local work=${out%.json}.aot
    local log=${out%.json}.log
    rm -rf "$work"; mkdir -p "$work"

    local begin
    begin=$(date +%s)
    if ! ( cd "$ROOT" && timeout -s KILL "$LIMIT" "${BENTO:-bento}" run "$ROOT/bento-cli.js" -- \
            --bento-emit-payload="$work" --iteration-count="$ITER" --worst-case-count="$WORST" "$test" ) > "$log" 2>&1; then
        write_result "$out" "$test" FAIL "" "$(( $(date +%s) - begin ))" "could not emit a payload"
        return
    fi
    local payload=$work/$test.js
    [ -f "$payload" ] || { write_result "$out" "$test" FAIL "" "$(( $(date +%s) - begin ))" "no payload was written"; return; }

    if ! "${BENTO:-bento}" build "$payload" -o "$work/bin" >> "$log" 2>&1; then
        local reason
        reason=$(tr -d '\n' < "$log" | sed 's/  */ /g; s/.*not yet lowerable ([^)]*): //; s/.*ERROR *//' | cut -c1-200)
        write_result "$out" "$test" NOLOWER "" "$(( $(date +%s) - begin ))" "$reason"
        return
    fi

    begin=$(date +%s)
    timeout -s KILL "$LIMIT" "$work/bin" > "${out%.json}.run.log" 2>&1
    local rc=$? dur=$(( $(date +%s) - begin ))
    local line
    line=$(grep -m1 '^JETSTREAM_RESULTS ' "${out%.json}.run.log")
    if [ -n "$line" ]; then
        write_result "$out" "$test" OK "" "$dur" "" "${line#JETSTREAM_RESULTS }"
    elif [ "$rc" -eq 137 ]; then
        write_result "$out" "$test" TIMEOUT "" "$dur" "exceeded ${LIMIT}s"
    else
        write_result "$out" "$test" FAIL "" "$dur" "$(first_failure "${out%.json}.run.log")"
    fi
}

# The note goes into a JSON string, so the two characters JSON gives a meaning to
# have to lose it. The quote becomes an apostrophe and the backslash goes, rather
# than either being escaped, because the note is a human-readable fragment of an
# error message and not something anything reads back. A note is also the least
# important field in the record, so it must not be able to cost the record: a
# refusal naming an Annex B octal escape put a bare \2 in one, and json.load then
# refused the whole file.
first_failure() {
    grep -m1 -iE 'JETSTREAM_ERROR|failed:|error|not defined|is not a|cannot|unsupported|assertion' "$1" \
        | tr -d '\r\\' | sed 's/"/'"'"'/g' | cut -c1-200
}

write_result() {
    local out=$1 test=$2 status=$3 score=$4 seconds=$5 note=$6 times=${7:-null}
    printf '{"benchmark":"%s","status":"%s","score":%s,"seconds":%s,"note":"%s","times":%s}\n' \
        "$test" "$status" "${score:-null}" "${seconds:-null}" "$note" "$times" > "$out"
}

# ---------------------------------------------------------------------------

case "${1:-}" in
    ""|--help|-h)
        sed -n '2,46p' "$0" | sed 's/^# \{0,1\}//'
        exit 0 ;;
    --list)
        group_members all | sort
        exit 0 ;;
    --status)
        engine=${2:?--status needs an engine}
        group=${3:-default}
        dir=$CACHE/$HOST/$MODE/$engine-$(engine_stamp "$engine")-$(harness_stamp)
        [ -d "$dir" ] || { echo "nothing cached for $engine at $dir"; exit 0; }
        echo "$dir"
        for status in OK FAIL NOLOWER TIMEOUT; do
            n=$(grep -l "\"status\":\"$status\"" "$dir"/*.json 2>/dev/null | wc -l | tr -d ' ')
            [ "$n" = 0 ] || printf '  %-8s %s\n' "$status" "$n"
        done
        # The estimate, which is the point of caching in the first place: a sweep
        # that takes hours has to be able to say how many hours are left. Mean
        # seconds over what is already cached times what is not is a crude model
        # and the right one, because the cost is dominated by the benchmark's own
        # iteration budget rather than by which benchmark it is, and because the
        # sweep is serial so the mean composes by addition.
        done_n=$(ls "$dir"/*.json 2>/dev/null | wc -l | tr -d ' ')
        total=$(group_members "$group" | wc -l | tr -d ' ')
        spent=$(sed 's/.*"seconds":\([0-9]*\).*/\1/' "$dir"/*.json 2>/dev/null | awk '{s+=$1} END {print s+0}')
        if [ "$done_n" -gt 0 ]; then
            printf '  %-8s %s of %s in %sm, mean %ss\n' cached "$done_n" "$total" \
                "$(( spent / 60 ))" "$(( spent / done_n ))"
            [ "$done_n" -lt "$total" ] && printf '  %-8s ~%sm for the remaining %s\n' left \
                "$(( (total - done_n) * spent / done_n / 60 ))" "$(( total - done_n ))"
        else
            printf '  %-8s 0 of %s, no estimate yet\n' cached "$total"
        fi
        exit 0 ;;
esac

# One engine, or several interleaved. `bench/run.sh d8 default` is the first;
# `bench/run.sh --sweep jsc,d8,sm,qjs default` is the second, and it runs every
# engine on one benchmark before moving to the next.
#
# The interleaving is not a convenience. These machines are shared, and a sweep
# that runs each engine to completion in turn gives each engine a different half
# hour of someone else's load. One sweep here had d8 score richards at 330 and
# then, thirty minutes later under a compile storm, at 24. Interleaving cannot
# make a loaded machine quiet, but it makes the noise common-mode: every engine
# sees the same minute, so the ratios between them survive even when the absolute
# numbers do not.
if [ "$1" = --sweep ]; then
    shift
    IFS=, read -r -a ENGINES <<< "${1:?--sweep needs a comma-separated engine list}"
    shift
else
    ENGINES=("$1"); shift
fi

# Not GROUPS: bash keeps that name for the caller's group ids and an assignment to
# it is silently dropped, which leaves a loop running over /etc/group.
SELECTED=("$@")
[ ${#SELECTED[@]} -gt 0 ] || SELECTED=(default)

declare -A DIRS
for engine in "${ENGINES[@]}"; do
    # Checked here rather than inside the loop so a missing setting costs one line
    # instead of one line per benchmark.
    if [ "$engine" = bento-aot ] && [ -z "${BENTO_MODULE_ROOT:-}" ]; then
        die "bento-aot needs BENTO_MODULE_ROOT set to a checkout of github.com/tamnd/bento; bento build links the runtime out of it"
    fi
    DIRS[$engine]=$CACHE/$HOST/$MODE/$engine-$(engine_stamp "$engine")-$(harness_stamp)
    mkdir -p "${DIRS[$engine]}"
    echo "cache: ${DIRS[$engine]}"
done

# The whole work list is built before anything runs, because group_members shells
# out to the driver once per group and doing that between benchmarks would put an
# interpreter start-up inside the window the timings are drawn from.
MEMBERS=()
for group in "${SELECTED[@]}"; do
    members=$(group_members "$group")
    # A group name that matches nothing is taken as a benchmark name, so a single
    # benchmark can be re-run without inventing a group for it.
    [ -n "$members" ] || members=$group
    while read -r test; do
        [ -n "$test" ] || continue
        MEMBERS+=("$group	$test")
    done <<< "$members"
done

last_group=
for entry in "${MEMBERS[@]}"; do
    group=${entry%%	*}
    test=${entry#*	}
    if [ "$group" != "$last_group" ]; then
        echo
        echo "=== $group ==="
        last_group=$group
    fi
    for engine in "${ENGINES[@]}"; do
        out=${DIRS[$engine]}/$test.json
        if [ -f "$out" ] && [ "$FORCE" != 1 ]; then
            printf '%-30s %-10s %s\n' "$test" "$engine" "cached: $(sed 's/.*"status":"\([A-Z]*\)".*/\1/' "$out")"
            continue
        fi
        run_one "$engine" "$test" "$out"
        status=$(sed 's/.*"status":"\([A-Z]*\)".*/\1/' "$out")
        score=$(sed 's/.*"score":\([^,]*\).*/\1/' "$out")
        secs=$(sed 's/.*"seconds":\([^,]*\).*/\1/' "$out")
        note=$(sed 's/.*"note":"\([^"]*\)".*/\1/' "$out")
        printf '%-30s %-10s %-8s %5ss %s\n' "$test" "$engine" "$status" "$secs" "${score#null}${note}"
    done
done

echo
echo "done. bench/run.sh --status ${ENGINES[0]} for a summary."
