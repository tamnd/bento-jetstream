/*
 * Read what bench/run.sh cached and print one table with every engine side by
 * side, plus the reasons the entries that did not score did not score.
 *
 *     bento run bench/report.js
 *     bento run bench/report.js -- --host server3 --mode i5w2 --markdown
 *
 * It reads only the cache, never an engine, so it is instant and it works on a
 * machine that has none of the engines installed. Which is the point of caching:
 * the sweep happens on the benchmark host and the reading happens anywhere.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const args = process.argv.slice(2).filter((arg) => arg !== "--");

function flag(name, fallback) {
    const at = args.indexOf(`--${name}`);
    return at < 0 ? fallback : args[at + 1];
}

const CACHE = flag("cache", path.join(ROOT, "bench", "cache"));
const markdown = args.includes("--markdown");

if (!fs.existsSync(CACHE)) {
    console.error(`no cache at ${CACHE}; run bench/run.sh first`);
    process.exit(1);
}

// The cache is host/mode/engine-stamps/benchmark.json. Comparing across hosts is
// meaningless, and comparing across modes is worse than meaningless, so a report
// covers one host and one mode and says which.
const hosts = fs.readdirSync(CACHE).filter((entry) => fs.statSync(path.join(CACHE, entry)).isDirectory());
const host = flag("host", hosts[0]);
if (!host || !hosts.includes(host)) {
    console.error(`no results for host ${host ?? "(none)"}; have: ${hosts.join(", ") || "(none)"}`);
    process.exit(1);
}

const modes = fs.readdirSync(path.join(CACHE, host));
const mode = flag("mode", modes[0]);
if (!mode || !modes.includes(mode)) {
    console.error(`no results for mode ${mode ?? "(none)"} on ${host}; have: ${modes.join(", ") || "(none)"}`);
    process.exit(1);
}

const runsDir = path.join(CACHE, host, mode);

// One run per engine: the newest stamp wins, because a rebuilt bento supersedes
// the build before it and there is no sense showing both columns.
const runs = new Map();
for (const entry of fs.readdirSync(runsDir)) {
    const full = path.join(runsDir, entry);
    if (!fs.statSync(full).isDirectory())
        continue;
    // engine-<engine stamp>-<harness stamp>, and an engine name may hold a dash.
    const parts = entry.split("-");
    const engine = parts.slice(0, parts.length - 2).join("-");
    const mtime = fs.statSync(full).mtimeMs;
    const previous = runs.get(engine);
    if (!previous || mtime > previous.mtime)
        runs.set(engine, { dir: full, stamp: entry, mtime });
}

if (!runs.size) {
    console.error(`no engine results under ${runsDir}`);
    process.exit(1);
}

const engines = Array.from(runs.keys()).sort();
const rows = new Map();
for (const engine of engines) {
    for (const file of fs.readdirSync(runs.get(engine).dir)) {
        if (!file.endsWith(".json"))
            continue;
        const name = file.slice(0, -5);
        let entry;
        try {
            entry = JSON.parse(fs.readFileSync(path.join(runs.get(engine).dir, file), "utf8"));
        } catch {
            continue;
        }
        if (!rows.has(name))
            rows.set(name, {});
        rows.get(name)[engine] = entry;
    }
}

const names = Array.from(rows.keys()).sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

// The suite's own overall number is the geomean of the per-benchmark scores, so
// the summary uses the same shape. A benchmark that did not score on an engine is
// left out of that engine's geomean, and the count says how many it covered,
// because a geomean over 40 benchmarks is not the same claim as one over 75.
function geomean(values) {
    if (!values.length)
        return null;
    let logs = 0;
    for (const value of values)
        logs += Math.log(value);
    return Math.exp(logs / values.length);
}

function cell(entry) {
    if (!entry)
        return "";
    if (entry.status === "OK" && entry.score !== null && entry.score !== undefined)
        return Number(entry.score).toFixed(2);
    if (entry.status === "OK")
        return "ran";
    return entry.status.toLowerCase();
}

const width = Math.max(...names.map((name) => name.length), 20);
const columns = engines.map((engine) => Math.max(engine.length, 8));

console.log(`host ${host}, mode ${mode}`);
for (const engine of engines)
    console.log(`  ${engine.padEnd(12)} ${runs.get(engine).stamp}`);
console.log("");

const line = (cells) => markdown
    ? `| ${cells[0].padEnd(width)} | ${cells.slice(1).map((c, i) => c.padStart(columns[i])).join(" | ")} |`
    : `${cells[0].padEnd(width)}  ${cells.slice(1).map((c, i) => c.padStart(columns[i])).join("  ")}`;

console.log(line(["benchmark", ...engines]));
if (markdown)
    console.log(`|${"-".repeat(width + 2)}|${columns.map((c) => "-".repeat(c + 2)).join("|")}|`);

for (const name of names)
    console.log(line([name, ...engines.map((engine) => cell(rows.get(name)[engine]))]));

console.log("");
const scoredCounts = [];
const overall = [];
for (const engine of engines) {
    const scores = names
        .map((name) => rows.get(name)[engine])
        .filter((entry) => entry && entry.status === "OK" && typeof entry.score === "number")
        .map((entry) => entry.score);
    scoredCounts.push(String(scores.length));
    const mean = geomean(scores);
    overall.push(mean === null ? "" : mean.toFixed(2));
}
console.log(line(["scored", ...scoredCounts]));
console.log(line(["geomean of scored", ...overall]));

console.log("");
console.log("Why the rest did not score:");
const reasons = new Map();
for (const name of names) {
    for (const engine of engines) {
        const entry = rows.get(name)[engine];
        if (!entry || entry.status === "OK")
            continue;
        const key = `${engine}\t${entry.status}\t${(entry.note ?? "").trim()}`;
        reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
}
const ranked = Array.from(reasons.entries()).sort((a, b) => b[1] - a[1]);
for (const [key, count] of ranked) {
    const [engine, status, note] = key.split("\t");
    console.log(`  ${String(count).padStart(3)}  ${engine.padEnd(11)} ${status.padEnd(8)} ${note.slice(0, 110)}`);
}
