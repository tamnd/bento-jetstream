/*
 * JetStream 3 entry point for bento.
 *
 * The suite's own cli.js assumes a JavaScript shell: it calls load(), readFile()
 * and print(), and for each benchmark it asks the engine for a fresh global
 * object through Realm.createAllowCrossRealmAccess on d8,newGlobal on
 * SpiderMonkey, or runString on JSC. bento is a Node-shaped runtime rather than
 * a shell, so this file supplies the shell surface on top of what bento does
 * have, and the driver grows an isBento branch next to the other three.
 *
 * Run it with:
 *
 *     bento run bento-cli.js -- [--flags] [test ...]
 *
 * The flags are cli.js's. What bento cannot do yet, and what each gap costs in
 * benchmarks, is written down in bento-blockers.md.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { Buffer } = require("buffer");

const ROOT = __dirname;

// A benchmark asks for its files by a path relative to the suite root, the way
// a shell resolves them against its working directory. Anchor on the root
// instead so the runner works from anywhere.
function resolveInSuite(file) {
    return path.resolve(ROOT, String(file));
}

// The shell builtins JetStream reaches for. read(file, "binary") is the one the
// Wasm benchmarks and the compressed-resource path use; it is here so that what
// they hit is the missing WebAssembly object rather than a missing reader.
globalThis.print = (...args) => console.log(args.join(" "));
globalThis.printErr = (...args) => console.error(args.join(" "));
globalThis.readFile = (file) => fs.readFileSync(resolveInSuite(file), "utf8");
globalThis.read = (file, mode) => {
    if (mode === "binary")
        return new Uint8Array(fs.readFileSync(resolveInSuite(file)));
    return globalThis.readFile(file);
};
globalThis.readbuffer = (file) => new Uint8Array(fs.readFileSync(resolveInSuite(file))).buffer;
globalThis.load = (file) => (0, eval)(globalThis.readFile(file));

// Error.captureStackTrace is V8's, and shell-config.js's console.trace shim
// binds to it unconditionally.
if (typeof Error.captureStackTrace !== "function") {
    Error.captureStackTrace = (target) => {
        target.stack = new Error().stack ?? "";
    };
}

const argv = process.argv.slice(2).filter((arg) => arg !== "--");

// Two flags of our own, kept off cli.js's table because that table is upstream's
// and its Params object rejects a key it does not know. They drive the AOT path,
// which runs a benchmark as a native binary compiled by `bento build` instead of
// on the interpreter, in three passes:
//
//     bento run bento-cli.js --bento-emit-payload=DIR ...    # pass 1, writes DIR/<name>.js
//     bento build DIR/<name>.js -o BIN/<name> && BIN/<name>  # pass 2, compiles and runs
//     bento run bento-cli.js --bento-aot-results=DIR ...     # pass 3, scores
//
// Passes 1 and 3 are bookkeeping and are not measured. Pass 2 is the measurement,
// and nothing about it touches the interpreter: the timing calls are inside the
// compiled program. aot-run.sh drives all three.
globalThis.bentoEmitPayload = takeFlag("--bento-emit-payload=");
globalThis.bentoAOTResults = takeFlag("--bento-aot-results=");
globalThis.bentoWriteFile = (file, text) => fs.writeFileSync(file, text);
globalThis.bentoReadFile = (file) => fs.readFileSync(file, "utf8");
globalThis.bentoJoinPath = (dir, base) => path.join(dir, base);
// A Wasm benchmark's prefetched resources run to megabytes, and base64 written in
// JavaScript over that much data is minutes of interpreter time per benchmark.
// Buffer does it in Go.
globalThis.bentoBase64 = (bytes) => Buffer.from(bytes.buffer ?? bytes).toString("base64");

if (globalThis.bentoEmitPayload)
    fs.mkdirSync(globalThis.bentoEmitPayload, { recursive: true });

function takeFlag(prefix) {
    const at = argv.findIndex((arg) => arg.startsWith(prefix));
    if (at < 0)
        return null;
    const value = argv[at].slice(prefix.length);
    argv.splice(at, 1);
    return value;
}

// Three resources ship compressed, and inflating them in-tree needs the
// WebAssembly build of zlib that bento cannot load. The driver's bento branch
// reads the uncompressed sibling that bento-decompress.js leaves instead, so
// check for those here and say so plainly rather than failing later inside a
// benchmark.
//
// Prefetching stays on, unlike --no-prefetch, because with it off the driver
// hands each benchmark a `load("...")` call to run for itself, and bento's load
// is an indirect eval whose top-level let and class declarations do not outlive
// the call. Prefetched, the file contents are inlined into the payload instead,
// which is what the single-scope approximation in the driver needs.
const COMPRESSED = ["SeaMonster/inspector-json-payload.js.z", "RexBench/FlightPlanner/waypoints.js.z", "wasm/argon2/build/argon2.wasm.z"];

const missing = COMPRESSED.map((file) => file.replace(/\.z$/, "")).filter((file) => !fs.existsSync(resolveInSuite(file)));
if (missing.length) {
    console.error("These resources are only in the tree compressed:");
    for (const file of missing) console.error("    " + file);
    console.error("");
    console.error("The driver's in-tree path inflates them with a WebAssembly build of zlib");
    console.error("that bento cannot load, but node:zlib can, so bento does it itself:");
    console.error("");
    console.error("    bento run bento-decompress.js");
    process.exit(1);
}

globalThis.arguments = argv;

// cli.js, shell-config.js, params.js and the driver are four scripts that a
// shell's load() would evaluate one after another in the same global, so their
// top-level let and class declarations stay visible to each other. An indirect
// eval gives each call its own declarative scope that dies with it, which would
// lose every one of them. Joining the four into a single program puts them back
// in one scope.
const sources = [
    fs.readFileSync(path.join(ROOT, "utils", "shell-config.js"), "utf8"),
    // shell-config.js hardcodes isD8 and isSpiderMonkey off for us; this is the
    // third host flag, read by the driver.
    "var isBento = true;",
    cliFlagParsingFrom(fs.readFileSync(path.join(ROOT, "cli.js"), "utf8")),
    fs.readFileSync(path.join(ROOT, "utils", "params.js"), "utf8"),
    fs.readFileSync(path.join(ROOT, "JetStreamDriver.js"), "utf8"),
    tail(),
];

// cli.js's own body is reused rather than reimplemented, so the flags stay the
// flags the suite documents. Its four load() calls and its trailing dispatch are
// what have to go: the loads are done here in order, and the dispatch runs after
// the driver rather than before it.
function cliFlagParsingFrom(source) {
    return source
        .replace(/^\s*load\(.*\);\s*$/gm, "")
        .replace(/^async function runJetStream\(\)[\s\S]*?^}\s*$/m, "")
        .replace(/^if \(printHelp\)[\s\S]*$/m, "");
}

function tail() {
    return `
(async function () {
    if (printHelp) {
        help();
        return;
    }
    if (dumpTestList) {
        JetStream.dumpTestList();
        return;
    }
    try {
        await JetStream.initialize();
        await JetStream.start();
    } catch (e) {
        console.error("JetStream3 failed: " + e);
        if (e && e.stack)
            console.error(e.stack);
        throw e;
    }
})();
`;
}

(0, eval)(sources.join("\n;\n"));
